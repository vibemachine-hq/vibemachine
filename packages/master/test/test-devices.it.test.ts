// Test devices against a real adbd and sshd (VM-3120), started by scripts/test-devices-it.sh: an Android and an SSH
// device are registered, reserved and used in the same way, through the API and the real CLI.
import { readFileSync, rmSync } from 'node:fs';
import { testDeviceDir, type TestDeviceView } from '@vibem/shared';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../../cli/src/index.js';
import { processIO } from '../../cli/src/io.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { hostAdb, newAdbKey } from '../src/nodes/adb.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

const host = process.env.VIBEM_IT_DEVICE_HOST;
const adbPort = Number(process.env.VIBEM_IT_DEVICE_ADB_PORT);
const sshPort = Number(process.env.VIBEM_IT_DEVICE_SSH_PORT);

describe.skipIf(!host)('test devices, real adbd and sshd (VM-3120)', () => {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const env = loadEnv({ VIBEM_ROLE: 'master', VIBEM_SECRETS_KEY: Buffer.alloc(32, 7).toString('base64') });
  let app: Awaited<ReturnType<typeof buildApp>>;
  let url: string;
  let key: string;
  const runs: { id: string; token: string }[] = [];

  const cli = async (token: string, runId: string, ...argv: string[]) => {
    const out: string[] = [];
    const io = {
      ...(await processIO()),
      out: (l: string) => void out.push(l),
      err: (l: string) => void out.push(l),
      env: { ...process.env, VIBEM_API: url, VIBEM_TOKEN: token, VIBEM_RUN_ID: runId },
    };
    return { code: await main(argv, io), text: out.join('\n') };
  };

  beforeAll(async () => {
    key = readFileSync(process.env.VIBEM_IT_DEVICE_KEY!, 'utf8');
    app = await buildApp({ env, logger: pino({ level: 'silent' }), db, tokens });
    url = await app.listen({ host: '127.0.0.1', port: await freeTestPort() });
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    for (let i = 0; i < 2; i++) {
      const run = db.repos.runs.create({
        ...{ project_id: project.id, mode: 'dev', provider: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
        ...{ task_ids: [], status: 'running' },
      } as never);
      runs.push({ id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret });
    }
    const owner = tokens.create({ scope: 'owner' }).secret;
    for (const body of [
      { name: 'Phone', connection: { type: 'adb_wifi', host, port: adbPort } },
      { name: 'Board', connection: { type: 'ssh', host, port: sshPort, username: 'root' }, credential: { value: key } },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/test-devices',
        headers: { authorization: `Bearer ${owner}` },
        payload: { ...body, all_projects: true },
      });
      expect(res.statusCode, res.body).toBe(201);
    }
    await vi.waitFor(() => expect(db.repos.testDevices.list().map((d) => d.online)).toEqual([true, true]), {
      timeout: 20_000,
    });
  }, 60_000);

  afterAll(async () => {
    const io = await processIO();
    await io.exec!('adb', ['kill-server'], { timeoutMs: 5_000 });
    for (const r of runs) rmSync(testDeviceDir(r.id), { recursive: true, force: true });
    await app.close();
    db.close();
  });

  it.each(['Phone', 'Board'])(
    '%s: taken by one run, used, refused to the other, given back',
    async (name) => {
      const [a, b] = runs as [(typeof runs)[0], (typeof runs)[0]];
      const took = await cli(a.token, a.id, 'test-device', 'take', name, '--json');
      expect(took.code, took.text).toBe(0);
      expect(took.text).not.toContain('PRIVATE KEY');
      const link = JSON.parse(took.text) as { ssh: string | null; adb_serial: string | null };
      const io = await processIO();
      // What the run was given works as it is.
      const [cmd, ...args] = (link.ssh ?? `adb -s ${link.adb_serial} shell`).split(' ') as [string, ...string[]];
      const used = await io.exec!(cmd, [...args, 'echo hello from $(uname -s)'], { timeoutMs: 15_000 });
      expect(used.out).toContain('hello from Linux');
      const refused = await cli(b.token, b.id, 'test-device', 'take', name);
      expect([refused.code, refused.text]).toEqual([1, expect.stringContaining(`in use by run ${a.id}`)]);
      const seen = db.repos.testDevices.list().find((d) => d.name === name) as TestDeviceView;
      expect(seen.facts).toMatchObject({ os: 'linux', os_version: expect.stringContaining('Debian') as string });
      expect((await cli(a.token, a.id, 'test-device', 'release', name)).code).toBe(0);
      expect((await cli(b.token, b.id, 'test-device', 'take', name)).code).toBe(0);
    },
    60_000,
  );

  it('the master connects with a key of its own and reads the facts', async () => {
    const out = await hostAdb().authorize({ host: host!, port: adbPort, key: newAdbKey() });
    expect(out).toContain('vibem.os=Linux');
    await expect(
      hostAdb('adb', 0).authorize({
        host: host!,
        port: adbPort,
        key: newAdbKey(),
        pairing: { port: 1, code: '123456' },
      }),
    ).rejects.toThrow('pairing failed');
    await expect(hostAdb('no-adb-here').authorize({ host: host!, port: 1, key: newAdbKey() })).rejects.toThrow(
      'has no adb',
    );
  }, 60_000);
});
