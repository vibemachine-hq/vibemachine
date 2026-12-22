/**
 * VM-2222: `POST /projects/:id/git-provider` (`vibem project move-git`) changes
 * `projects.git_provider` but not the `repo_host` role the legacy mirror pinned to the old provider in the project's
 * config, and the mirror does not run after it (its path is not among the writes the mirror follows). Until another
 * write or a restart starts the mirror, `vibem pr|issue|ci` and pipeline `git` steps still act on the old provider.
 * Expected: DECISIONS 2026-12-08 (VM-1355): the move is there so that nothing goes to the old provider any more; SPEC
 * §17.44.8 "`Project.git_provider` → the project's `repo_host` override".
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../../../../packages/master/src/db/data-migrations.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

/** GitHub with the owners `acme` and `globex`; each has a repo `shop-app` with one open pull request. */
const github = (input: unknown): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  if (url.pathname === '/user') return answer({ login: 'acme-bot', id: 1 });
  const org = /^\/users\/(acme|globex)$/.exec(url.pathname)?.[1];
  if (org) return answer({ login: org, type: 'Organization' });
  const [, repoOwner, rest] = /^\/repos\/(acme|globex)\/shop-app(\/pulls)?$/.exec(url.pathname) ?? [];
  if (repoOwner && !rest) {
    const base = `https://github.com/${repoOwner}/shop-app`;
    const own = { login: repoOwner };
    return answer({ name: 'shop-app', full_name: `${repoOwner}/shop-app`, owner: own, clone_url: `${base}.git`, html_url: base, default_branch: 'main', private: true, size: 1 }); // prettier-ignore
  }
  if (rest) {
    const head = { ref: 'feature', sha: 'b'.repeat(40) };
    return answer([{ number: 7, title: `at ${repoOwner}`, state: 'open', head, base: { ref: 'main' } }]);
  }
  return answer({ message: 'Not Found' }, 404);
};

const api = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  // The mirror runs in a setImmediate after the answer.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
};

beforeEach(async () => {
  vi.stubGlobal('fetch', github);
  db = memoryDb();
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true }); // as a master start does
  const tokens = new TokenService({ repos: db.repos });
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
  for (const [name, org] of [
    ['github', 'acme'],
    ['hub', 'globex'],
  ]) {
    const row = await api('POST', '/integrations', {
      name,
      provider: 'github',
      url: 'https://github.com',
      settings: { owner: org },
      auth: { method: 'token', secret: { value: `fake-github-token-value-${org}` } }, // secret-scan: allow (fake)
    });
    expect(row.status, JSON.stringify(row.body)).toBe(201);
  }
  const p = db.repos.projects.create({ slug: 'shop', name: 'shop', git_provider: 'github' } as never);
  const remote = 'https://github.com/acme/shop-app.git';
  db.repos.repos.create({ project_id: p.id, name: 'app', role: 'code', remote, provider_access: true });
  // Any write on the project lets the mirror pin the role, as its creation through the API does.
  expect((await api('PATCH', '/projects/shop', { name: 'Shop' })).status).toBe(200);
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

const pulls = async () => {
  const res = await api('POST', '/integrations/repo_host/ops/pr.list', { args: {}, project: 'shop' });
  return { integration: res.body.integration, titles: res.body.result?.map((r: { title: string }) => r.title) };
};

it('control: before the move the calls go to the provider the project is on', async () => {
  expect(await pulls()).toEqual({ integration: 'github', titles: ['at acme'] });
});

/** The owner's steps: the remote points at the new account's copy, then the project moves. */
async function move() {
  const remote = 'https://github.com/globex/shop-app.git';
  expect((await api('PATCH', '/projects/shop/repos/app', { remote })).status).toBe(200);
  const moved = await api('POST', '/projects/shop/git-provider', { provider: 'hub' });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(db.repos.projects.getBySlug('shop')!.git_provider).toBe('hub');
}

it('control: after the next write on any project they go to the new provider', async () => {
  await move();
  expect((await api('PATCH', '/projects/shop', { name: 'Shop two' })).status).toBe(200);
  expect(await pulls()).toEqual({ integration: 'hub', titles: ['at globex'] });
});

it('after the move to another git provider they go to the new one', async () => {
  await move();
  expect(await pulls()).toEqual({ integration: 'hub', titles: ['at globex'] });
});
