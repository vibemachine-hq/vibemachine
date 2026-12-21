/**
 * Pipeline step targets in the app (task VM-848): the real ssh and http targets run a pipeline's steps through the
 * executor. ssh uses a fake `ssh` binary that runs the script it gets here (as the remote `sh -c 'eval "$(cat)"'`
 * would) and a fake key scan; http a local server. The real sshd: test/pipeline-ssh.it.test.ts (scripts/ssh-it.sh).
 * Covers: outputs across targets, secrets never in logs, the first-use pin recorded on the pipeline (a new version)
 * with its public key, later runs without a key exchange (VM-1203), a changed host key failing the step before any
 * login, a fingerprint-only pin, the dry-run's key check and login with the vault's key (VM-2192), and save-time
 * target checks.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pipeline, PipelinePlan, PipelineRun, PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { keyFingerprint } from '../src/git/ssh.js';
import { shellQuote } from '../src/pipelines/targets/shell.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

const SECRET = 'step-target-secret-0042'; // secret-scan: allow (fake)
const hostKey = () =>
  `ssh-ed25519 ${generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`;
const fp = (line: string) => keyFingerprint(line.split(' ')[1]!);

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let dir: string;
let calledFile: string;
let offered: string[];
let serverKeys: string;
let scans = 0;
/** What the fake host offers (the key scan and the fake ssh's host key check). */
const offer = (keys: string[]) => {
  offered = keys;
  writeFileSync(serverKeys, keys.map((k) => `${k}\n`).join(''));
};
let server: Server;
let port: number;
let hits: string[];

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-step-targets-'));
  calledFile = join(dir, 'ssh-called');
  const fakeSsh = join(dir, 'ssh');
  serverKeys = join(dir, 'server-keys');
  // Checks the host key like ssh (the one known_hosts line against what the "server" offers now), then logs in.
  writeFileSync(
    fakeSsh,
    `#!/bin/sh
for a in "$@"; do case "$a" in UserKnownHostsFile=*) kh="\${a#UserKnownHostsFile=}";; esac; done
key=$(cut -d' ' -f2- "$kh")
grep -qxF "$key" ${shellQuote(serverKeys)} || { echo "Host key verification failed." >&2; exit 255; }
touch ${shellQuote(calledFile)}
exec sh -c 'eval "$(cat)"'
`,
  );
  chmodSync(fakeSsh, 0o755);
  offer([hostKey()]);
  scans = 0;
  hits = [];
  port = await freeTestPort();
  server = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(req.url?.includes('fail') ? 500 : 200).end(`seen ${req.url}`);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'WEB_TOKEN', value: SECRET, project_ids: [shop.id] });
  vault.put({ name: 'DEPLOY_KEY', value: 'fake-private-key', project_ids: [shop.id] }); // secret-scan: allow (fake)
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineSsh: {
      keyscan: () => {
        scans++;
        return Promise.resolve(offered);
      },
      sshBin: fakeSsh,
    },
    pipelineTiming: { minuteMs: 2000, abortGraceMs: 2000, sleep: () => Promise.resolve() },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const yaml = (name: string, extra = '') => `
name: ${name}
secrets: [{env: TOKEN, secret: WEB_TOKEN}]
steps:
  - name: remote
    target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: DEPLOY_KEY${extra}}}
    run: 'echo "remote got $TOKEN"; echo "ver=3" >> "$VIBEM_OUTPUT"'
  - name: check
    target: {http: {method: POST, url: "http://127.0.0.1:${port}/hook?v={{steps.remote.outputs.ver}}"}}
`;

async function runToEnd(pipeline: string): Promise<PipelineRunDetail> {
  const started = await call('POST', `/pipelines/${pipeline}/run?project=shop`, {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = (started.body as unknown as PipelineRun).id;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const r = (await call('GET', `/pipeline-runs/${id}`)).body as unknown as PipelineRunDetail;
    if (['succeeded', 'failed', 'cancelled'].includes(r.status)) return r;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${r.status}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

describe('ssh and http steps (VM-848)', () => {
  it('run in order with outputs between them; the first connection pins the host key on the pipeline', async () => {
    const created = await call('POST', '/pipelines', { project: 'shop', yaml: yaml('ship') });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const run = await runToEnd('ship');
    expect(run.status, JSON.stringify(run)).toBe('succeeded');
    expect(run.steps.map((s) => [s.name, s.status, s.outputs])).toEqual([
      ['remote', 'succeeded', { ver: '3' }],
      ['check', 'succeeded', { status: '200' }],
    ]);
    expect(hits).toEqual(['/hook?v=3']);
    expect(run.logs.remote).toContain('remote got ');
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(run.logs.remote).toContain(`pinned the host key of 192.0.2.10 on first use: ${fp(offered[0]!)}`);
    expect(run.logs.check).toContain('HTTP 200');
    expect(run.logs.check).toContain('seen /hook?v=3');
    // The pin is a new version of the pipeline (its history shows it).
    const p = (await call('GET', '/pipelines/ship?project=shop')).body as unknown as Pipeline;
    expect(p.version).toBe(2);
    expect(p.steps[0]!.target.ssh!.host_key).toBe(fp(offered[0]!));
    // With the key itself (VM-1203): later runs trust it in the login connection, no key exchange first.
    expect(p.steps[0]!.target.ssh!.host_public_key).toBe(offered[0]);
    scans = 0;
    expect((await runToEnd('ship')).status).toBe('succeeded');
    expect(scans).toBe(0);

    // The host's key changes: the step fails with a clear message in the key exchange, before any login.
    rmSync(calledFile, { force: true });
    const pinned = p.steps[0]!.target.ssh!.host_key;
    offer([hostKey()]);
    const changed = await runToEnd('ship');
    expect(changed.status).toBe('failed');
    expect(changed.steps[0]!.error).toBe(
      `host key of 192.0.2.10 changed (pinned ${pinned}): Host key verification failed; not logged in. If the ` +
        'host was really reinstalled, check the new key out of band and set host_key on the step',
    );
    expect(changed.steps[1]!.status).toBe('skipped');
    expect(existsSync(calledFile)).toBe(false);
    expect(scans).toBe(0);
  });

  it('a fingerprint pin without the key (as the owner sets one): one key exchange finds a change, ssh never starts', async () => {
    const pinned = fp(hostKey());
    await call('POST', '/pipelines', { project: 'shop', yaml: yaml('owner-pin', `, host_key: "${pinned}"`) });
    const run = await runToEnd('owner-pin');
    expect(run.steps[0]!.error).toBe(
      `host key of 192.0.2.10 changed (pinned ${pinned}, got ${fp(offered[0]!)}); not ` +
        'connecting. If the host was really reinstalled, check the new key out of band and set host_key on the step',
    );
    // Every key type once (ed25519, ecdsa, rsa), one after the other: none has the pinned fingerprint.
    expect(scans).toBe(3);
    expect(existsSync(calledFile)).toBe(false);
    // The right fingerprint: one key exchange, and its key is recorded beside it (no exchange next time).
    await call('POST', '/pipelines', { project: 'shop', yaml: yaml('owner-ok', `, host_key: "${fp(offered[0]!)}"`) });
    expect((await runToEnd('owner-ok')).status).toBe('succeeded');
    expect(scans).toBe(4);
    const p = (await call('GET', '/pipelines/owner-ok?project=shop')).body as unknown as Pipeline;
    expect(p.steps[0]!.target.ssh).toMatchObject({ host_key: fp(offered[0]!), host_public_key: offered[0] });
    expect((await runToEnd('owner-ok')).status).toBe('succeeded');
    expect(scans).toBe(4);
  });

  it('steps that pinned different key types of a host (an older dry-run) each get their own key recorded', async () => {
    const ed = hostKey();
    const rsa = `ssh-rsa ${ed.split(' ')[1]!.split('').reverse().join('')}`;
    offer([ed, rsa]);
    await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `
name: mixed
steps:
  - {name: a, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: DEPLOY_KEY, host_key: "${fp(ed)}"}}, run: 'true'}
  - {name: b, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: DEPLOY_KEY, host_key: "${fp(rsa)}"}}, run: 'true'}
`,
    });
    expect((await runToEnd('mixed')).status).toBe('succeeded');
    const p = (await call('GET', '/pipelines/mixed?project=shop')).body as unknown as Pipeline;
    expect(p.steps.map((s) => s.target.ssh!.host_public_key)).toEqual([ed, rsa]);
    const before = scans;
    expect((await runToEnd('mixed')).status).toBe('succeeded');
    expect(scans).toBe(before);
  });

  it('the dry-run compares the key (and pins an unpinned one); save refuses what the targets cannot do', async () => {
    await call('POST', '/pipelines', { project: 'shop', yaml: yaml('dry') });
    const plan = (await call('POST', '/pipelines/dry/test?project=shop', {})).body as unknown as PipelinePlan;
    // The service hands the target the vault (VM-2192): it logs in with the step's key and runs nothing else.
    expect(plan.steps[0]!.checks).toEqual([
      { check: 'host key', status: 'ok', detail: `pinned ${fp(offered[0]!)} of 192.0.2.10 (first use)` },
      { check: 'login', status: 'ok', detail: 'logged in as deploy@192.0.2.10 (key DEPLOY_KEY)' },
    ]);
    expect(existsSync(calledFile)).toBe(true);
    offer([hostKey()]);
    const again = (await call('POST', '/pipelines/dry/test?project=shop', {})).body as unknown as PipelinePlan;
    expect(again.ok).toBe(false);
    expect(again.steps[0]!.checks[0]).toMatchObject({ status: 'error', detail: expect.stringContaining('changed') });

    const refused = await call('POST', '/pipelines', { project: 'shop', yaml: yaml('far', ', via_node: pi') });
    expect(refused.status).toBe(400);
    // via_node (VM-1151) names a node of the cluster.
    expect(JSON.stringify(refused.body)).toContain('steps[0].target.ssh.via_node: node pi not found');
  });

  it('an http step with an unexpected status fails the run', async () => {
    await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `
name: probe
steps:
  - {name: check, target: {http: {url: "http://127.0.0.1:${port}/fail"}}}
`,
    });
    const run = await runToEnd('probe');
    expect(run.status).toBe('failed');
    // The error names the status, not the step's internal exit code (VM-1252).
    expect(run.steps[0]).toMatchObject({ exit_code: 1, error: 'HTTP 500, expected 200', outputs: {} });
    expect(run.logs.check).toContain('HTTP 500 Internal Server Error — expected 200');
  });

  it('a docker step through a Docker-host integration: the dry-run pins its ssh:// host key on the step (VM-1157)', async () => {
    const add = await call('POST', '/integrations', {
      name: 'dock',
      provider: 'docker',
      kinds: ['deploy'],
      settings: { docker_host: 'ssh://deploy@192.0.2.40:2200' },
      auth: { method: 'ssh_key', secret: 'DEPLOY_KEY' },
    });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    const created = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `
name: engine
steps:
  - {name: up, target: {docker: {integration: dock}}, run: 'docker compose up -d'}
`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const plan = (await call('POST', '/pipelines/engine/test?project=shop', {})).body as unknown as PipelinePlan;
    expect(plan.steps[0]!.checks).toContainEqual({
      check: 'host key',
      status: 'ok',
      detail: `pinned ${fp(offered[0]!)} of 192.0.2.40 (first use)`,
    });
    expect(plan.steps[0]!.checks).toContainEqual({
      check: 'login',
      status: 'ok',
      detail: 'logged in as deploy@192.0.2.40; Docker engine answers',
    });
    const p = (await call('GET', '/pipelines/engine?project=shop')).body as unknown as Pipeline;
    expect(p.steps[0]!.target.docker).toEqual({
      integration: 'dock',
      host_key: fp(offered[0]!),
      host_public_key: offered[0],
    });
    // Inline settings beside the integration are refused at save.
    const both = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `
name: both
steps:
  - {name: up, target: {docker: {integration: dock, url: "ssh://deploy@192.0.2.40"}}, run: 'true'}
`,
    });
    expect(both.status).toBe(400);
    expect(JSON.stringify(both.body)).toContain('give either an integration or url and secrets, not both');
  });
});
