// A project moves from a Gitea to a git integration without a provider record (Forgejo, VM-3178), also when its repo was
// re-pointed by hand with a credential of its own.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let controller: string;
let forge: string;

const REMOTE = 'https://forgejo.example.com/acme/shop-app.git';

/** Two servers with Gitea's API; only the Forgejo one has `acme/shop-app`. Each refuses the other's token. */
const servers = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  const mine = url.hostname === 'forgejo.example.com' ? 'forgejo' : 'gitea';
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  if (!auth.includes(`fake-${mine}-token`)) return answer({ message: 'token is required' }, 401);
  const path = url.pathname.replace('/api/v1', '');
  if (path === '/user') return answer({ login: 'acme', is_admin: false });
  if (path === '/version') return answer({ version: '9.0.3+gitea-1.22.0' });
  if (mine === 'forgejo' && path === '/repos/acme/shop-app') {
    return answer({ name: 'shop-app', full_name: 'acme/shop-app', owner: { login: 'acme' }, clone_url: REMOTE });
  }
  return answer({ message: 'not found' }, 404);
};

const api = async (method: string, url: string, payload?: object, token = owner) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
};

beforeEach(async () => {
  vi.stubGlobal('fetch', servers);
  db = memoryDb();
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) });
  vault.put({ name: 'OWN_TOKEN', value: 'fake-forgejo-token-own', project_ids: [] }); // secret-scan: allow (fake)
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
  for (const [name, provider] of [
    ['home', 'gitea'],
    ['forge', 'forgejo'],
  ]) {
    const row = await api('POST', '/integrations', {
      name,
      provider,
      kinds: ['git'],
      url: `https://${provider}.example.com`,
      auth: { method: 'token', secret: { value: `fake-${provider}-token-0123456789` } }, // secret-scan: allow (fake)
    });
    expect(row.status, JSON.stringify(row.body)).toBe(201);
    if (name === 'forge') forge = row.body.id;
  }
  const p = db.repos.projects.create({ slug: 'shop', name: 'shop', git_provider: 'home' } as never);
  controller = tokens.create({ scope: `controller:${p.id}` }).secret;
  db.repos.repos.create({
    project_id: p.id,
    name: 'app',
    role: 'code',
    remote: REMOTE,
    credential: 'OWN_TOKEN',
    provider_access: false,
    remote_trusted: true,
  });
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

const project = () => db.repos.projects.getBySlug('shop')!;
const repo = () => db.repos.repos.getByName(project().id, 'app')!;

it('a controller dry-runs without a card; the move itself stays the owner’s', async () => {
  const body = { provider: 'forge', dry_run: true };
  const dry = await api('POST', '/projects/shop/git-provider', body, controller);
  expect(dry.status, JSON.stringify(dry.body)).toBe(200);
  expect(dry.body).toMatchObject({
    from: 'home',
    to: 'forge',
    blocking: [],
    repos: [{ name: 'app', hosted: true, provider_access: true, credential_removed: 'OWN_TOKEN' }],
  });
  expect(db.repos.inbox.list({})).toEqual([]);
  expect((await api('POST', '/projects/shop/git-provider', { provider: 'forge' }, controller)).status).toBe(403);
  expect([project().git_provider, repo().credential]).toEqual(['home', 'OWN_TOKEN']);
});

it('moves by id with the repos’ access; rename, removal and the host being off follow', async () => {
  const moved = await api('POST', '/projects/shop/git-provider', { provider: forge });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(project().git_provider).toBe('forge');
  expect(repo()).toMatchObject({ provider_access: true, credential: null, host: null });
  const roles = (await api('GET', '/projects/shop/integrations')).body.roles as { role: string; value: unknown }[];
  expect(roles.find((r) => r.role === 'repo_host')?.value).toBe('forge');

  expect((await api('PATCH', `/integrations/${forge}`, { name: 'codehost' })).status).toBe(200);
  expect(project().git_provider).toBe('codehost');
  const removed = await api('DELETE', `/integrations/${forge}`);
  expect(removed.status).toBe(409);

  // Off: the default provider never answers for its repos (VM-1364).
  expect((await api('PATCH', `/integrations/${forge}`, { enabled: false })).status).toBe(200);
  const account = await api('GET', '/projects/shop/git-account');
  expect(account.body).toMatchObject({ provider: 'codehost', kind: 'none' });
});

it('names where integrations are listed for an unknown one, and the real product in errors', async () => {
  const unknown = await api('POST', '/projects/shop/git-provider', { provider: 'nope', dry_run: true });
  expect(unknown.status).toBe(400);
  expect(unknown.body.error.message).toContain('vibem integration ls --kind git');
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ message: 'no' }, { status: 403 })));
  const refused = await api('POST', '/projects/shop/git-provider', { provider: 'forge', dry_run: true });
  expect(refused.body.error.message).toContain('Forgejo refused');
});
