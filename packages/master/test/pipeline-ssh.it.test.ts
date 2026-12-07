/**
 * Pipeline ssh steps against a real sshd (task VM-848; run by scripts/ssh-it.sh, which starts the throwaway
 * `vibem-test-ssh` container and sets VIBEM_IT_SSH_HOST/PORT/CONTAINER). The master's real ssh target (OpenSSH
 * `ssh-keyscan` + `ssh`) runs a pipeline with a key from the vault: env and outputs, the first-use pin, a password
 * login through askpass, then the container gets new host keys and the next run fails without logging in. VM-1203:
 * against a second sshd with a harsh PerSourcePenalties, a three-step run scans once and retries the refused login.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Pipeline, PipelineRun, PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { publicKeyOf, sshKeyScan } from '../src/git/ssh.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const host = process.env.VIBEM_IT_SSH_HOST;
const port = Number(process.env.VIBEM_IT_SSH_PORT ?? 3117);
const container = process.env.VIBEM_IT_SSH_CONTAINER ?? 'vibem-test-ssh';
/** A second sshd in the container with PerSourcePenalties `noauth:15 min:15` (VM-1203; ssh-it.sh, runs only). */
const penaltyPort = Number(process.env.VIBEM_IT_SSH_PENALTY_PORT ?? 0);
const SECRET = 'it-pipeline-secret-0815'; // secret-scan: allow (fake)
const PASSWORD = `pw-${randomBytes(6).toString('hex')}`;

const root = (script: string) =>
  execFileSync('docker', ['exec', '-u', 'root', container, 'sh', '-c', script], { encoding: 'utf8' });

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

async function call(method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

async function runToEnd(pipeline: string, timeoutMs = 60_000): Promise<PipelineRunDetail> {
  const started = await call('POST', `/pipelines/${pipeline}/run?project=shop`, {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = (started.body as unknown as PipelineRun).id;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = (await call('GET', `/pipeline-runs/${id}`)).body as unknown as PipelineRunDetail;
    if (['succeeded', 'failed', 'cancelled'].includes(r.status)) return r;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${r.status}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** Waits until sshd offers other keys than `before` (it re-executes on SIGHUP; no fixed sleep). */
async function waitForNewKeys(before: string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const now = await sshKeyScan(host!, port).catch(() => before);
    if (now.join() !== before.join()) return;
    if (Date.now() > deadline) throw new Error('sshd did not pick up the new host keys');
    await new Promise((r) => setTimeout(r, 300));
  }
}

describe.skipIf(!host)('pipeline ssh steps against sshd (VM-848)', () => {
  beforeAll(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    owner = tokens.create({ scope: 'owner' }).secret;
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    vault.put({ name: 'IT_DEPLOY_KEY', value: key, project_ids: [shop.id] });
    vault.put({ name: 'IT_TOKEN', value: SECRET, project_ids: [shop.id] });
    vault.put({ name: 'IT_PASSWORD', value: PASSWORD, project_ids: [shop.id] });
    execFileSync(
      'docker',
      ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
      { input: `${publicKeyOf(key, 'vibem-pipeline-it').public_key}\n` },
    );
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      vault,
    });
    await app.ready();
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    db?.close();
  });

  it('runs the command with env and outputs, pins the key, logs in by password, fails on a changed key', async () => {
    const yaml = (name: string, auth: string) => `
name: ${name}
secrets: [{env: TOKEN, secret: IT_TOKEN}]
vars: {GREETING: "it's \\"quoted\\" $HOME"}
steps:
  - name: remote
    target: {ssh: {host: ${host}, port: ${port}, user: git, ${auth}}}
    run: 'echo "user=$(id -un) token=$TOKEN greeting=$GREETING"; echo "remote_host=$(hostname)" >> "$VIBEM_OUTPUT"; ls /srv/r.git >/dev/null'
`;
    const created = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: yaml('remote', 'key_secret: IT_DEPLOY_KEY'),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const run = await runToEnd('remote');
    expect(run.status, JSON.stringify(run)).toBe('succeeded');
    expect(run.logs.remote).toContain(`user=git token=`);
    expect(run.logs.remote).toContain(`greeting=it's "quoted" $HOME`);
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(run.steps[0]!.outputs.remote_host).toMatch(/\S/);
    const pinned = ((await call('GET', '/pipelines/remote?project=shop')).body as unknown as Pipeline).steps[0]!.target
      .ssh!.host_key!;
    expect(pinned).toMatch(/^SHA256:/);
    expect(run.logs.remote).toContain(`pinned the host key of ${host} on first use: ${pinned}`);

    // A password login (askpass from a private file); the container's sshd allows it for this test only.
    root(
      `echo 'git:${PASSWORD}' | chpasswd && sed -i 's/^PasswordAuthentication no/PasswordAuthentication yes/' ` +
        '/etc/ssh/sshd_config && kill -HUP 1',
    );
    // sshd re-executes on SIGHUP: a connection in that moment fails, so the step retries instead of a fixed sleep.
    const created2 = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `${yaml('by-password', 'password_secret: IT_PASSWORD')}    retries: 3\n    retry_delay_seconds: 1\n`,
    });
    expect(created2.status, JSON.stringify(created2.body)).toBe(201);
    const byPassword = await runToEnd('by-password');
    expect(byPassword.status, JSON.stringify(byPassword)).toBe('succeeded');
    expect(byPassword.logs.remote).toContain('user=git');
    expect(JSON.stringify(byPassword)).not.toContain(PASSWORD);

    // New host keys: the pinned pipeline fails with a clear message and never connects.
    const before = await sshKeyScan(host!, port);
    root('rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && kill -HUP 1');
    await waitForNewKeys(before);
    const changed = await runToEnd('remote');
    expect(changed.status).toBe('failed');
    // The pin holds the key itself (VM-1203): ssh trusts only it in the login connection and stops at the exchange.
    expect(changed.steps[0]!.error).toContain(
      `host key of ${host} changed (pinned ${pinned}): Host key verification failed; not logged in`,
    );
    expect(changed.logs.remote ?? '').not.toContain('user=git');
  }, 180_000);

  // VM-1203: a second sshd in the container with a harsh PerSourcePenalties (`noauth:15 min:15`: two connections
  // without login block the source for about 30 s). ssh-it.sh starts it only where its port is reachable (inside a run: by container name).
  it.skipIf(!penaltyPort)(
    'sshd PerSourcePenalties: one key scan per host, the refused login retried, later steps log in at once',
    async () => {
      // The penalty is real: two key scans put it above `min` (sshd: "activating ipv4 penalty of 30 seconds"), the
      // next connection is dropped. The run below starts inside that penalty, like the owner's after a dry-run.
      await sshKeyScan(host!, penaltyPort, 'ed25519');
      await sshKeyScan(host!, penaltyPort, 'ed25519');
      await expect(sshKeyScan(host!, penaltyPort, 'ed25519')).rejects.toThrow(/found no host keys/);
      const step = (name: string) => `
  - name: ${name}
    target: {ssh: {host: ${host}, port: ${penaltyPort}, user: git, key_secret: IT_DEPLOY_KEY}}
    run: 'echo "${name} on $(hostname)"'`;
      const created = await call('POST', '/pipelines', {
        project: 'shop',
        yaml: `name: penalised\nsteps:${step('one')}${step('two')}${step('three')}\n`,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const run = await runToEnd('penalised', 200_000);
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      // The scan (or the login after it) hit the penalty: the step waited and said why; the others needed no scan.
      expect(run.logs.one).toContain("sshd's PerSourcePenalties (OpenSSH >= 9.8) or MaxStartups may be refusing");
      expect(run.logs.two).not.toContain('again in');
      expect(run.logs.three).not.toContain('again in');
      const p = (await call('GET', '/pipelines/penalised?project=shop')).body as unknown as Pipeline;
      const pins = p.steps.map((s) => [s.target.ssh!.host_key, s.target.ssh!.host_public_key?.split(' ')[0]]);
      expect(new Set(pins.map((x) => x.join(' '))).size).toBe(1);
      expect(pins[0]![1]).toBe('ssh-ed25519');
    },
    240_000,
  );
});
