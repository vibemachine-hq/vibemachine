/**
 * One project on two accounts of the same provider (VM-3117), through the API of a real master: a repo is created in the
 * personal account, its operations and webhook deliveries are its own, and a taken name or a missing permission says so.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { SecretVault } from '../secrets/index.js';
import { webhookSecretName } from '../webhooks/git.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let vault: SecretVault;

let created: { path: string; body: Record<string, unknown> }[];
let refuse: Response | undefined;

/** GitHub: the organisation `acme` and the user `me`, the token's own account; each has a repo `shop-app`. */
const github = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  const path = url.pathname;
  if (path === '/user') return answer({ login: 'me', id: 1 });
  if (path === '/users/acme') return answer({ login: 'acme', type: 'Organization' });
  if (path === '/users/me') return answer({ login: 'me', type: 'User' });
  if (path === '/user/repos' && init?.method === 'POST') {
    if (refuse) return Promise.resolve(refuse.clone());
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    created.push({ path, body });
    const full_name = `me/${String(body.name)}`;
    return answer(
      { name: body.name, full_name, owner: { login: 'me' }, clone_url: `https://github.com/${full_name}.git` },
      201,
    );
  }
  const pulls = /^\/repos\/(acme|me)\/shop-app\/pulls$/.exec(path)?.[1];
  if (pulls) {
    const head = { ref: 'feature', sha: 'b'.repeat(40) };
    return answer([{ number: 7, title: `of ${pulls}`, state: 'open', head, base: { ref: 'main' } }]);
  }
  return answer({ message: 'Not Found' }, 404);
};

const api = async (method: string, url: string, payload?: object, token = owner) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
};

beforeEach(async () => {
  created = [];
  refuse = undefined;
  vi.stubGlobal('fetch', github);
  db = memoryDb();
  // As a master start does: with it a GitHub integration is also the git provider projects are hosted on (VM-819).
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

async function setup() {
  for (const [name, account] of [
    ['work', 'acme'],
    ['personal', 'me'],
  ]) {
    const row = await api('POST', '/integrations', {
      name,
      provider: 'github',
      url: 'https://github.com',
      settings: { owner: account },
      auth: { method: 'token', secret: { value: `fake-github-token-value-${account}` } }, // secret-scan: allow (fake)
    });
    expect(row.status, JSON.stringify(row.body)).toBe(201);
  }
  const p = db.repos.projects.create({ slug: 'shop', name: 'shop', git_provider: 'work' } as never);
  const remote = 'https://github.com/acme/shop-app.git';
  const app = db.repos.repos.create({ project_id: p.id, name: 'app', role: 'code', remote, provider_access: true });
  return { p, app };
}

it('creates a private repo in the personal account; the other repo stays with the organisation', async () => {
  await setup();
  const res = await api('POST', '/projects/shop/repos', { name: 'port', host: 'personal', remote_name: 'my-port' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body).toMatchObject({ host: 'personal', remote: 'https://github.com/me/my-port.git' });
  expect(created).toEqual([{ path: '/user/repos', body: expect.objectContaining({ name: 'my-port', private: true }) }]);
});

it('a taken name and a missing permission say so and keep nothing', async () => {
  const { p } = await setup();
  const add = () => api('POST', '/projects/shop/repos', { name: 'port', host: 'personal', remote_name: 'my-port' });
  const exists = [{ resource: 'Repository', field: 'name', message: 'name already exists on this account' }];
  refuse = Response.json({ message: 'Repository creation failed.', errors: exists }, { status: 422 });
  const taken = await add();
  expect(taken.status).toBe(409);
  expect(taken.body.error.message).toContain('me/my-port already exists');
  expect(taken.body.error.details).toEqual({ field: 'remote_name' });
  refuse = Response.json({ message: 'Resource not accessible by personal access token' }, { status: 403 });
  const denied = await add();
  expect(denied.status).toBe(503);
  expect(denied.body.error.message).toContain('Resource not accessible by personal access token');
  expect(db.repos.repos.list(p.id).map((r) => r.name)).toEqual(['app']);
});

it('operations and webhook deliveries of two repos of one name go to their own account', async () => {
  const { p, app: orgRepo } = await setup();
  const mine = db.repos.repos.create({
    project_id: p.id,
    name: 'fork',
    remote: 'https://github.com/me/shop-app.git',
    host: 'personal',
    provider_access: true,
  });
  const controller = tokens.create({ scope: `controller:${p.id}` }).secret;
  const pulls = async (ref: string, repo: string) =>
    (await api('POST', `/integrations/${ref}/ops/pr.list`, { args: { repo } }, controller)).body.result?.map(
      (x: { title: string }) => x.title,
    );
  expect(await pulls('work', 'app')).toEqual(['of acme']);
  expect(await pulls('personal', 'fork')).toEqual(['of me']);
  expect(await pulls('personal', 'app')).toBeUndefined();

  const secret = 'fake-webhook-secret'; // secret-scan: allow (fake)
  vault.put({ name: webhookSecretName(p.id), value: secret, project_ids: [p.id] });
  for (const [full_name, repo] of [
    ['me/shop-app', mine],
    ['acme/shop-app', orgRepo],
  ] as const) {
    const payload = JSON.stringify({
      ref: 'refs/tags/v1',
      after: 'c'.repeat(40),
      repository: { name: 'shop-app', full_name },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/github/${p.id}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`,
      },
      payload,
    });
    expect(res.statusCode, res.body).toBe(202);
    const tagged = db.repos.events.list({ type: 'repo.tagged', limit: 5 });
    expect(tagged.some((e) => (e.data as { repo_id?: string }).repo_id === repo.id)).toBe(true);
  }
});
