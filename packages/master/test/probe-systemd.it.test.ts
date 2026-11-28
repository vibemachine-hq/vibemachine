// The autonomous bootstrap line end to end on a real systemd machine (tasks 420/503/504): a Debian container booting
// systemd runs `curl -fsSL http://<master>/bootstrap/<token> | sh`; the real probe build (SEA, from
// packages/node/build-probe.mjs) is installed as vibem-probe.service, registers (token used up and removed from its
// env file), connects over HTTPS pinned to the master's CA, reports its inventory and runs `id -u` as root inside an
// open session only. Run through scripts/probe-it.sh (builds the probe and the vibem-test-systemd:dev image).
//   VIBEM_IT_PROBE_DIR=<dir with vibem-probe-<arch>.gz> pnpm vitest run packages/master/test/probe-systemd.it.test.ts
// Container: vibem-test-probe (256 MB, private cgroup namespace, default bridge network), removed afterwards.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Probe } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const probeDir = process.env.VIBEM_IT_PROBE_DIR;
const NAME = 'vibem-test-probe';
const IMAGE = 'vibem-test-systemd:dev';
const run = promisify(execFile);

/** `docker exec` without blocking the event loop (the master answering the container runs in this process). */
async function inBox(script: string): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run('docker', ['exec', NAME, 'sh', '-c', script], { timeout: 300_000 });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

async function until(cond: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe.skipIf(!probeDir)('bootstrap line on a systemd machine with the real probe (task 504)', () => {
  let dir: string;
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let master: string;
  let owner: string;

  beforeAll(async () => {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
    const gateway = execFileSync(
      'docker',
      ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'],
      {
        encoding: 'utf8',
      },
    ).trim();
    dir = mkdtempSync(join(tmpdir(), 'vibem-probe-it-'));
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    process.env.VIBEM_PROBE_DIR = probeDir;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      nodeTls: new NodeTls({
        dir: join(dir, 'tls'),
        local: () => ({ dns: ['localhost'], ips: ['127.0.0.1', gateway] }),
      }),
    });
    delete process.env.VIBEM_PROBE_DIR;
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: gateway }));
    master = `${gateway}:${port}`;
    // systemd as PID 1 needs a writable cgroup: its own namespace only (private), never the host's.
    execFileSync('docker', [
      'run',
      '-d',
      '--name',
      NAME,
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--pids-limit',
      '256',
      '--cgroupns=private',
      '--cap-add',
      'SYS_ADMIN',
      '--security-opt',
      'apparmor=unconfined',
      '--tmpfs',
      '/run',
      '--tmpfs',
      '/run/lock',
      '--entrypoint',
      'sh',
      IMAGE,
      '-c',
      'mount -o remount,rw /sys/fs/cgroup && exec /sbin/init',
    ]);
    await until(
      async () => /running|degraded/.test((await inBox('systemctl is-system-running || true')).out),
      60_000,
      'systemd',
    );
  }, 120_000);

  afterAll(async () => {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
    await app?.close();
    mdb?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://${master}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${owner}`,
        connection: 'close',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return (await res.json()) as unknown;
  };
  const probes = async () => ((await api('GET', '/probes')) as { items: Probe[] }).items;

  it(
    'installs, registers, connects, reports inventory and runs root commands only in a session',
    { timeout: 300_000 },
    async () => {
      const { token } = (await api('POST', '/nodes/provision-tokens', { name: 'test box' })) as { token: string };
      const line = `curl -fsSL http://${master}/bootstrap/${token} | sh`;
      const installed = await inBox(line);
      expect(installed.code, installed.out).toBe(0);
      expect(installed.out).toContain('master CA verified');
      await until(
        async () => (await probes())[0]?.status === 'connected' && !!(await probes())[0]?.inventory,
        60_000,
        'probe',
      );
      const [probe] = await probes();
      expect(probe).toMatchObject({ name: 'test box', os: 'Debian GNU/Linux 12 (bookworm)', status: 'connected' });
      expect(probe!.inventory).toMatchObject({ os: { id: 'debian', version: '12' }, ssh: false, desktop: false });
      expect(probe!.inventory!.memory_mb).toBeGreaterThan(0);
      const box = await inBox(
        'systemctl is-active vibem-probe.service; stat -c %a /etc/vibemachine/probe.state; ' +
          'grep -c VIBEM_PROVISION_TOKEN /etc/vibemachine/probe.env || true',
      );
      expect(box.out.split('\n').slice(0, 3)).toEqual(['active', '600', '0']);

      const probesSvc = app.probes!;
      await expect(
        probesSvc.exec(probe!.id, 'prov-it', { argv: ['id', '-u'] }, { timeout_s: 30, actor: 'owner' }),
      ).rejects.toThrow(/not open/);
      probesSvc.openSession(probe!.id, 'prov-it', 'owner');
      const id = await probesSvc.exec(probe!.id, 'prov-it', { argv: ['id', '-u'] }, { timeout_s: 30, actor: 'owner' });
      expect(id).toMatchObject({ ok: true, exit_code: 0, stdout: '0\n' });
      const script = await probesSvc.exec(
        probe!.id,
        'prov-it',
        { script: 'echo $HOME; exit 4' },
        { timeout_s: 30, actor: 'owner' },
      );
      expect(script).toMatchObject({ ok: false, exit_code: 4, stdout: '/root\n' });

      // The token is used up: the same line now only explains.
      const again = await inBox(line);
      expect(again.code).toBe(1);
      expect(again.out).toMatch(/invalid, used or expired/);
      // A restart reconnects with the stored probe secret (no token any more); sessions are announced again.
      await inBox('systemctl restart vibem-probe.service');
      await until(async () => (await probes())[0]?.status === 'disconnected', 30_000, 'disconnect').catch(
        () => undefined,
      );
      await until(async () => (await probes())[0]?.status === 'connected', 60_000, 'reconnect');
      await until(
        async () =>
          probesSvc
            .exec(probe!.id, 'prov-it', { argv: ['true'] }, { timeout_s: 30, actor: 'owner' })
            .then((r) => r.ok)
            .catch(() => false),
        30_000,
        'session after reconnect',
      );
    },
  );
});
