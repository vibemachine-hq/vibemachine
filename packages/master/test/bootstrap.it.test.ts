// The bootstrap line in a real Debian container (task 420): `curl -fsSL http://<master>/bootstrap/<token> | sh` as
// root against a throwaway master with node TLS. systemd itself is faked (a `systemctl` that logs, /run/systemd/system)
// — the real unit start is task 504's IT with a systemd container and the probe build.
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/master/test/bootstrap.it.test.ts
// Containers: vibem-test-bootstrap-*, 128 MB, --rm, host network (they reach the master on 127.0.0.1).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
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

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = 'vibemachine-run:dev';

describe.skipIf(!enabled)('bootstrap line in a Debian container (task 420)', () => {
  let dir: string;
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let port: number;
  let owner: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-bootstrap-'));
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    mkdirSync(join(dir, 'probe'));
    const fakeProbe = '#!/bin/sh\necho fake probe\n';
    writeFileSync(join(dir, 'probe', 'vibem-probe-arm64.gz'), gzipSync(fakeProbe));
    writeFileSync(join(dir, 'probe', 'vibem-probe-amd64.gz'), gzipSync(fakeProbe));
    process.env.VIBEM_PROBE_DIR = join(dir, 'probe');
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
    });
    delete process.env.VIBEM_PROBE_DIR;
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  });
  afterAll(async () => {
    await app?.close();
    mdb?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const token = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/nodes/provision-tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json', connection: 'close' },
      body: '{}',
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { token: string }).token;
  };

  const FAKE_SYSTEMD =
    'mkdir -p /run/systemd/system && ' +
    `printf '#!/bin/sh\\necho "$*" >> /tmp/systemctl.log\\n' > /usr/local/bin/systemctl && ` +
    'chmod +x /usr/local/bin/systemctl';

  /** Runs `prep; <line>; after` in a fresh container; returns the combined output and the line's exit code. */
  const run = async (line: string, opts: { prep?: string; after?: string; user?: string } = {}) => {
    const script = [opts.prep ?? 'true', `(${line}); echo "EXIT=$?"`, opts.after ?? 'true'].join('\n');
    const name = `vibem-test-bootstrap-${Math.random().toString(36).slice(2, 8)}`;
    // Async: the master answering the container runs in this process.
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn('docker', [
        'run',
        '--rm',
        '--name',
        name,
        '--memory',
        '128m',
        '--network',
        'host',
        '--user',
        opts.user ?? '0:0',
        '--entrypoint',
        'sh',
        IMAGE,
        '-c',
        script,
      ]);
      let text = '';
      child.stdout.on('data', (d: Buffer) => (text += d.toString()));
      child.stderr.on('data', (d: Buffer) => (text += d.toString()));
      const timer = setTimeout(() => {
        execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
        reject(new Error(`timed out: ${text}`));
      }, 120_000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(text);
      });
    });
    const exit = Number(/EXIT=(\d+)/.exec(out)?.[1] ?? -1);
    return { out, exit };
  };
  const line = (t: string, pipe = '') => `curl -fsSL http://127.0.0.1:${port}/bootstrap/${t} ${pipe}| sh`;

  it('installs the probe with a root-only env file and starts its unit', { timeout: 300_000 }, async () => {
    const t = await token();
    const { out, exit } = await run(line(t), {
      prep: FAKE_SYSTEMD,
      after: [
        'echo "probe=$(/usr/local/lib/vibemachine/vibem-probe)"',
        'echo "envmode=$(stat -c %a /etc/vibemachine/probe.env) confmode=$(stat -c %a /etc/vibemachine)"',
        'cat /etc/vibemachine/probe.env',
        'grep -q "^ExecStart=/usr/local/lib/vibemachine/vibem-probe$" /etc/systemd/system/vibem-probe.service && echo unit=ok',
        'cat /tmp/systemctl.log',
      ].join('\n'),
    });
    expect(exit, out).toBe(0);
    expect(out).toContain('master CA verified');
    expect(out).toContain('probe=fake probe');
    expect(out).toContain('envmode=600 confmode=700');
    expect(out).toContain(`VIBEM_MASTER=https://127.0.0.1:${port}`);
    expect(out).toContain(`VIBEM_PROVISION_TOKEN=${t}`);
    expect(out).toContain('VIBEM_CA_FILE=/etc/vibemachine/ca.pem');
    expect(out).toContain('unit=ok');
    expect(out).toMatch(/daemon-reload\nenable vibem-probe.service\nrestart vibem-probe.service/);
  });

  it('aborts on a CA that does not match the line, before installing anything', { timeout: 300_000 }, async () => {
    const t = await token();
    const { out, exit } = await run(line(t, `| sed "s/^CA_SHA256=.*/CA_SHA256='${'0'.repeat(64)}'/" `), {
      prep: FAKE_SYSTEMD,
      after: 'test -e /usr/local/lib/vibemachine && echo installed=yes || echo installed=no',
    });
    expect(exit).toBe(1);
    expect(out).toMatch(/the master's CA does not match this line/);
    expect(out).toContain('installed=no');
  });

  it('refuses without root, without systemd, on SteamOS, and for an unknown token', { timeout: 300_000 }, async () => {
    const t = await token();
    const noRoot = await run(line(t), { prep: FAKE_SYSTEMD, user: '1000:1000' });
    expect(noRoot.out).toMatch(/run it as root/);
    expect(noRoot.exit).toBe(1);
    const noSystemd = await run(line(t));
    expect(noSystemd.out).toMatch(/does not run systemd/);
    const steam = await run(line(t), {
      prep: `${FAKE_SYSTEMD} && printf 'ID=steamos\\nID_LIKE=arch\\nPRETTY_NAME="SteamOS"\\n' > /etc/os-release`,
    });
    expect(steam.out).toMatch(/SteamOS is a console\/immutable OS/);
    expect(steam.exit).toBe(1);
    const unknown = await run(line(`vbm_prov_${'0'.repeat(40)}`), { prep: FAKE_SYSTEMD });
    expect(unknown.out).toMatch(/invalid, used or expired/);
    expect(unknown.exit).toBe(1);
    // None of these left containers behind (--rm), and the image is untouched.
    expect(
      execFileSync('docker', ['ps', '-aq', '--filter', 'name=vibem-test-bootstrap-'], { encoding: 'utf8' }).trim(),
    ).toBe('');
  });
});
