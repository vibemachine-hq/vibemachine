// Provisioning probes end to end on one host (task 503): a real master and the real probe client over a WebSocket —
// registration uses the provisioning token up, the probe reports its inventory, commands run only for an open session
// (refused by the master otherwise), every command is audited, and a lost connection fails commands in flight.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectProbeInventory, ProbeClient, type ProbeRunFn } from '@vibem/node';
import type { Probe, ProbeExecResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { probeWebSocket } from './probe-ws.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-probes-'));
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
  });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${port}`;
const api = async (method: string, path: string, body?: unknown, token = owner) => {
  const res = await fetch(`${base()}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      connection: 'close',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
};

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const probes = async () => ((await api('GET', '/probes')).body as { items: Probe[] }).items;

function client(token: string, run: ProbeRunFn) {
  return new ProbeClient({
    master: base(),
    token,
    statePath: join(dir, `state-${Math.random()}`),
    hello: () => ({ proto: 1, version: '0.4.0', hostname: 'gpu-box', arch: 'amd64', os: 'Debian GNU/Linux 12' }),
    host: {
      readFile: () => Promise.resolve(null),
      exists: () => Promise.resolve(false),
      run: () => Promise.resolve({ code: null, stdout: '' }),
      hostname: () => 'gpu-box',
      arch: () => 'x64',
      kernel: () => '6.1',
      cpus: () => [],
      networkInterfaces: () => ({}),
      now: () => Date.now(),
    },
    connect: probeWebSocket,
    // Plain HTTP here (the real probe pins the CA over HTTPS: bootstrap.it / task 504).
    register: async (master, body) => {
      const res = await fetch(`${master}/api/v1/probes/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
    run,
    initialBackoffMs: 20,
  });
}

describe('provisioning probes (task 503)', () => {
  it('register with the token once, connect, report inventory; commands only inside an open session, audited', async () => {
    const created = (await api('POST', '/nodes/provision-tokens', { name: 'gpu box' })).body as { token: string };
    const ran: string[] = [];
    const run: ProbeRunFn = (command, _t, onOutput) => {
      ran.push('argv' in command ? command.argv.join(' ') : command.script);
      onOutput('stdout', 'Linux\n');
      return Promise.resolve({
        ok: true,
        exit_code: 0,
        signal: null,
        timed_out: false,
        stdout: 'Linux\n',
        stderr: '',
        truncated: false,
        error: null,
      });
    };
    const probe = client(created.token, run);
    expect(await probe.ensureRegistered()).toBe(true);
    // The token is used up: a second machine with the same line is refused.
    expect(await client(created.token, run).ensureRegistered()).toBe(false);
    expect(
      (
        await api(
          'POST',
          '/probes/register',
          { token: created.token, hello: { proto: 1, version: 'x', hostname: 'h', arch: 'arm64', os: 'x' } },
          '',
        )
      ).status,
    ).toBe(401);
    probe.start();
    await until(async () => (await probes())[0]?.inventory !== null && (await probes())[0]?.inventory !== undefined);
    const [listed] = await probes();
    expect(listed).toMatchObject({
      name: 'gpu box',
      hostname: 'gpu-box',
      arch: 'amd64',
      status: 'connected',
      sessions: [],
    });
    expect(listed!.inventory).toMatchObject({ hostname: 'gpu-box', arch: 'amd64' });
    // The probe list is the owner's.
    expect((await api('GET', '/probes', undefined, '')).status).toBe(401);

    const service = app.probes!;
    await expect(
      service.exec(listed!.id, 'prov-1', { argv: ['uname'] }, { timeout_s: 10, actor: 'owner' }),
    ).rejects.toThrow(/not open/);
    expect(ran).toEqual([]);
    service.openSession(listed!.id, 'prov-1', 'owner');
    await until(async () => (await probes())[0]!.sessions.includes('prov-1'));
    const chunks: string[] = [];
    // The session announcement and the command travel in order on one socket.
    const result: ProbeExecResult = await service.exec(
      listed!.id,
      'prov-1',
      { argv: ['uname'] },
      {
        timeout_s: 10,
        actor: 'owner',
        onOutput: (_s, d) => chunks.push(d),
      },
    );
    expect(result).toMatchObject({ ok: true, exit_code: 0, stdout: 'Linux\n' });
    expect(chunks).toEqual(['Linux\n']);
    expect(ran).toEqual(['uname']);
    const audit = mdb.repos.events
      .list()
      .filter((e) => e.type.startsWith('probe.'))
      .map((e) => `${e.type}: ${e.summary}`);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^probe\.registered: probe "gpu box" registered/),
        expect.stringMatching(/^probe\.connected/),
        expect.stringMatching(/^probe\.session: .*prov-1 may run commands/),
        'probe.exec: probe "gpu box" [prov-1]: uname → exit 0',
      ]),
    );
    // Closed again: refused by the master.
    service.closeSession(listed!.id, 'prov-1', 'owner');
    await expect(
      service.exec(listed!.id, 'prov-1', { argv: ['id'] }, { timeout_s: 10, actor: 'owner' }),
    ).rejects.toThrow(/not open/);
    probe.stop();
    await until(async () => (await probes())[0]!.status === 'disconnected');
    service.openSession(listed!.id, 'prov-2', 'owner');
    await expect(
      service.exec(listed!.id, 'prov-2', { argv: ['id'] }, { timeout_s: 10, actor: 'owner' }),
    ).rejects.toThrow(/not connected/);
    expect(collectProbeInventory).toBeTypeOf('function');
  });

  it('a command in flight fails when the probe disconnects', async () => {
    const created = (await api('POST', '/nodes/provision-tokens', {})).body as { token: string };
    let release!: () => void;
    const probe = client(created.token, () => new Promise<ProbeExecResult>((r) => (release = () => r({} as never))));
    await probe.ensureRegistered();
    probe.start();
    await until(async () => (await probes())[0]?.status === 'connected');
    const id = (await probes())[0]!.id;
    app.probes!.openSession(id, 's', 'owner');
    const pending = app.probes!.exec(id, 's', { script: 'sleep 100' }, { timeout_s: 100, actor: 'owner' });
    await new Promise((r) => setTimeout(r, 100));
    probe.stop();
    expect(await pending).toMatchObject({ ok: false, error: expect.stringMatching(/disconnected/) });
    release();
  });
});
