/**
 * Which integrations a project may use counts its own git provider as named by a role (SPEC §17.44.6), and that is the
 * provider's record, not its kind (VM-2273, found by VM-2222): records of other accounts share the kind `github`.
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;

/** GitHub with the owners `acme` and `globex`; each has a repo `shop-app` with one open pull request. */
const github = (input: unknown): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  if (url.pathname === '/user') return answer({ login: 'acme-bot', id: 1 });
  const org = /^\/users\/(acme|globex)$/.exec(url.pathname)?.[1];
  if (org) return answer({ login: org, type: 'Organization' });
  const pulls = /^\/repos\/(acme|globex)\/shop-app\/pulls$/.exec(url.pathname)?.[1];
  if (pulls) {
    const head = { ref: 'feature', sha: 'b'.repeat(40) };
    const title = pulls === 'acme' ? 'Add a cart' : 'Secret plans of globex';
    return answer([{ number: 7, title, state: 'open', head, base: { ref: 'main' } }]);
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
  vi.stubGlobal('fetch', github);
  db = memoryDb();
  // As a master start does: with it a GitHub integration is also the git provider projects are hosted on (VM-819).
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

/** A GitHub integration of the owner `org`. */
async function integration(name: string, org: string) {
  const row = await api('POST', '/integrations', {
    name,
    provider: 'github',
    url: 'https://github.com',
    settings: { owner: org },
    auth: { method: 'token', secret: { value: `fake-github-token-value-${org}` } }, // secret-scan: allow (fake)
  });
  expect(row.status, JSON.stringify(row.body)).toBe(201);
}

/** The owner's git provider `name`, and the project `shop` hosted on it with one repo; no role is set by hand. */
async function setup(name: string): Promise<string> {
  await integration(name, 'acme');
  const p = db.repos.projects.create({ slug: 'shop', name: 'shop', git_provider: name } as never);
  const remote = 'https://github.com/acme/shop-app.git';
  db.repos.repos.create({ project_id: p.id, name: 'app', role: 'code', remote, provider_access: true });
  // The legacy mirror follows every write on projects (their creation through the API too) and pins the role.
  expect((await api('PATCH', '/projects/shop', { name: 'Shop' })).status).toBe(200);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  expect(db.repos.projects.get(p.id)!.config_overrides).toMatchObject({ integrations: { roles: { repo_host: name } } });
  return tokens.create({ scope: `controller:${p.id}` }).secret;
}

const pulls = async (ref: string, token: string) => {
  const res = await api('POST', `/integrations/${ref}/ops/pr.list`, { args: {} }, token);
  return { status: res.status, titles: res.body.result?.map((p: { title: string }) => p.title) };
};

describe('integration ops of a project whose git provider record is not named after its kind', () => {
  it.each(['github', 'hub'])('control: by role and by name the calls reach its own provider %s', async (name) => {
    const controller = await setup(name);
    expect(await pulls('repo_host', controller)).toEqual({ status: 200, titles: ['Add a cart'] });
    expect(await pulls(name, controller)).toEqual({ status: 200, titles: ['Add a cart'] });
  });

  it('control: another account’s record with any other name is refused', async () => {
    await integration('gh-globex', 'globex');
    expect(await pulls('gh-globex', await setup('hub'))).toEqual({ status: 404, titles: undefined });
  });

  it('another account’s record named github is refused as well', async () => {
    await integration('github', 'globex');
    const controller = await setup('hub');
    expect(await pulls('repo_host', controller)).toEqual({ status: 200, titles: ['Add a cart'] });
    expect(await pulls('github', controller)).toEqual({ status: 404, titles: undefined });
  });
});
