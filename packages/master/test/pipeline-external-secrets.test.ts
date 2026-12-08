/**
 * External secret refs in pipelines (task VM-1218): `<integration>:<mount>/<path>#<key>` refs in a pipeline's secrets,
 * http header values and target credentials are checked at save (the integration exists and is a secrets
 * integration), read from the (in-memory) Vault when a run starts and redacted in its log; a Vault that is down fails
 * the run before any step with the 503 reason. Plain vault names keep working beside them. Webhook trigger secrets
 * may be refs too.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { ExtensionRegistry, type PipelineRun, type PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { VaultIntegrationAdapter } from '../src/integrations/secrets-vault.js';
import { HttpTarget } from '../src/pipelines/targets/http.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { FakeVault } from './fake-vault.js';
import { freeTestPort } from './ports.js';

const ROOT = 'hvs.fake-root-token-9876'; // secret-scan: allow (fake)
const CI_TOKEN = 'ci-token-from-vault-4711'; // secret-scan: allow (fake)
const HOOK_KEY = 'hook-key-from-vault-0815'; // secret-scan: allow (fake)
const LOCAL = 'local-vault-value-1234'; // secret-scan: allow (fake)
const REF = 'vault-main:secret/ci#token';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let fake: FakeVault;
let server: Server;
let port: number;
let seen: string[];
let portainerSaw: string[];

beforeEach(async () => {
  db = memoryDb();
  fake = new FakeVault();
  fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
  fake.put('secret/ci', { token: CI_TOKEN, hook: HOOK_KEY });
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'LOCAL_TOKEN', value: LOCAL, project_ids: [shop.id] });
  seen = [];
  portainerSaw = [];
  port = await freeTestPort();
  server = createServer((req, res) => {
    const got = `${req.url} ${req.headers.authorization ?? ''} ${req.headers['x-local'] ?? ''}`;
    seen.push(got);
    res.writeHead(200).end(`echo ${got}`);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    extensions: new ExtensionRegistry().register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch })),
    pipelineTargets: {
      http: new HttpTarget(),
      // Stands in for the portainer target: reads its integration's token the way it does (ctx.secret of the ref).
      portainer: {
        run: (ctx) => {
          portainerSaw.push(ctx.secret(REF));
          return Promise.resolve({ exit_code: 0 });
        },
      },
    },
    pipelineTiming: { minuteMs: 2000, abortGraceMs: 2000, sleep: () => Promise.resolve() },
  });
  await app.ready();
  const added = await call('POST', '/integrations', {
    name: 'vault-main',
    provider: 'vault',
    url: 'https://vault.example.com:8200',
    auth: { method: 'token', secret: { value: ROOT } },
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
});
afterEach(async () => {
  await app.close();
  db.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function call(method: string, url: string, payload?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as Record<string, unknown> };
}

async function runToEnd(pipeline: string): Promise<PipelineRunDetail> {
  const started = await call('POST', `/pipelines/${pipeline}/run?project=shop`, {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return waitRun((started.body as unknown as PipelineRun).id);
}

async function waitRun(id: string): Promise<PipelineRunDetail> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const r = (await call('GET', `/pipeline-runs/${id}`)).body as unknown as PipelineRunDetail;
    if (['succeeded', 'failed', 'cancelled'].includes(r.status)) return r;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${r.status}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

const yaml = (name: string, ref = REF) => `
name: ${name}
secrets: [{env: TOKEN, secret: "${ref}"}, {env: LOCAL, secret: LOCAL_TOKEN}]
steps:
  - name: call
    target:
      http:
        url: "http://127.0.0.1:${port}/hook"
        headers: {authorization: {secret: "${ref}"}, x-local: {secret: LOCAL_TOKEN}, x-hook: {secret: "vault-main:secret/ci#hook"}}
`;

describe('external secret refs in pipelines (VM-1218)', () => {
  it('stores refs, reads them from Vault when the run starts and redacts them; plain names beside them', async () => {
    const created = await call('POST', '/pipelines', { project: 'shop', yaml: yaml('ext') });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const run = await runToEnd('ext');
    expect(run.status, JSON.stringify(run)).toBe('succeeded');
    // The request got the real values.
    expect(seen).toEqual([`/hook ${CI_TOKEN} ${LOCAL}`]);
    // Its log (the server echoes them) and the whole run record show none of them.
    expect(JSON.stringify(run)).toContain('echo /hook ');
    const all = JSON.stringify(run);
    for (const v of [CI_TOKEN, HOOK_KEY, LOCAL]) expect(all).not.toContain(v);
  });

  it('a Vault that is down fails the run before any step with the 503 reason', async () => {
    await call('POST', '/pipelines', { project: 'shop', yaml: yaml('ext') });
    fake.down = true;
    const run = await runToEnd('ext');
    expect(run.status).toBe('failed');
    expect(run.error).toContain(REF);
    expect(run.error).toContain('503');
    expect(run.steps[0]!.status).not.toBe('succeeded');
    expect(seen).toEqual([]);
  });

  it('refuses at save a ref to an unknown or non-secrets integration', async () => {
    const unknown = await call('POST', '/pipelines', { project: 'shop', yaml: yaml('a', 'nope:secret/ci#token') });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain('nope:secret/ci#token');
    expect((unknown.body.error as { details: { reason: string } }).details.reason).toBe('unknown_reference');

    const hub = await call('POST', '/integrations', {
      name: 'hub',
      provider: 'ntfy',
      kinds: ['notify'],
      url: 'https://ntfy.example.com',
    });
    expect(hub.status, JSON.stringify(hub.body)).toBe(201);
    const wrong = await call('POST', '/pipelines', { project: 'shop', yaml: yaml('b', 'hub:secret/ci#token') });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).toContain('hub is not a secrets integration');
    expect((wrong.body.error as { details: { reason: string } }).details.reason).toBe('wrong_kind');
  });

  it('a webhook trigger whose secret is a ref verifies with the value from Vault', async () => {
    const created = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: `${yaml('hooked')}triggers: [{type: webhook, secret: "vault-main:secret/ci#hook"}]\n`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = (created.body as { id: string }).id;
    const body = '{"ref":"v1"}';
    const sig = `sha256=${createHmac('sha256', HOOK_KEY).update(body).digest('hex')}`;
    const hook = (signature: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/pipelines/${id}/hooks`,
        headers: { 'content-type': 'application/json', 'x-vibemachine-signature': signature },
        payload: body,
      });
    expect((await hook('sha256=00')).statusCode).toBe(401);
    const ok = await hook(sig);
    expect(ok.statusCode, ok.body).toBe(202);
    expect((await waitRun((ok.json() as { run_id: string }).run_id)).status).toBe('succeeded');
    fake.down = true;
    // The cached value serves within the TTL; with no cache the backend's 503 would answer (not a bad signature).
    expect([202, 200, 503]).toContain((await hook(sig)).statusCode);
  });

  it("reads an external ref that is a step integration's credential before the run starts", async () => {
    const pt = await call('POST', '/integrations', {
      name: 'pt',
      provider: 'portainer',
      kinds: ['deploy'],
      url: 'https://portainer.example.com',
      auth: { method: 'token', secret: REF },
    });
    expect(pt.status, JSON.stringify(pt.body)).toBe(201);
    const created = await call('POST', '/pipelines', {
      project: 'shop',
      yaml: 'name: stack\nsteps:\n  - name: deploy\n    target: {portainer: {integration: pt, endpoint: local, stack: shop}}\n',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const run = await runToEnd('stack');
    expect(run.status, JSON.stringify(run)).toBe('succeeded');
    expect(portainerSaw).toEqual([CI_TOKEN]);
  });
});
