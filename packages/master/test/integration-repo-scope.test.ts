/** Which repos an integration serves for a project (VM-2270, SPEC §17.44.6 Scope), through the API. */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
/** The project controller of `lab`: its git provider is `none` (generic remotes), its `repo_host` role names `hub`. */
let labController: string;
/** Requests to repos of the GitHub owner `acme`. */
let upstream: string[];

const repoJson = (name: string) => ({
  name,
  full_name: `acme/${name}`,
  owner: { login: 'acme' },
  clone_url: `https://github.com/acme/${name}.git`,
  html_url: `https://github.com/acme/${name}`,
  default_branch: 'main',
  private: true,
  size: 10,
});

/** GitHub with the owner `acme` and its private repos shop-app (project shop) and other-app (project other). */
const github = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? 'GET';
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  if (url.host !== 'api.github.com') return answer({ message: `unexpected host ${url.host}` }, 500);
  if (url.pathname === '/user') return answer({ login: 'acme-bot', id: 1 });
  if (url.pathname === '/users/acme') return answer({ login: 'acme', type: 'Organization' });
  const m = /^\/repos\/acme\/(shop-app|other-app)(\/.*)?$/.exec(url.pathname);
  if (!m) return answer({ message: 'Not Found' }, 404);
  const [, name, rest = ''] = m;
  if (rest) upstream.push(`${method} acme/${name}${rest}`);
  if (!rest) return answer(repoJson(name!));
  if (rest === '/pulls') {
    const branch = { ref: 'feature', sha: 'b'.repeat(40) };
    return answer([
      { number: 7, title: `Pull request of ${name}`, state: 'open', head: branch, base: { ref: 'main' } },
    ]);
  }
  if (rest === '/git/ref/heads/main') return answer({ object: { sha: 'a'.repeat(40) } });
  if (rest === '/git/ref/heads/feature') return answer({ object: { sha: 'b'.repeat(40) } });
  if (rest.startsWith('/compare/')) return answer({ status: 'ahead', ahead_by: 1, files: [] });
  if (method !== 'GET') return answer({ id: 1 }, 201);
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
  upstream = [];
  vi.stubGlobal('fetch', github);
  db = memoryDb();
  // As a master start does: with it a GitHub integration is also the git provider projects are hosted on (VM-819).
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
  // The owner's setup: one GitHub integration for every project, two projects with a repo each.
  const hub = await api('POST', '/integrations', {
    name: 'hub',
    provider: 'github',
    url: 'https://github.com',
    settings: { owner: 'acme' },
    auth: { method: 'token', secret: { value: 'fake-github-token-value-0815' } }, // secret-scan: allow (fake)
  });
  expect(hub.status, JSON.stringify(hub.body)).toBe(201);
  for (const slug of ['shop', 'other']) {
    const p = db.repos.projects.create({ slug, name: slug, git_provider: 'hub' } as never);
    db.repos.repos.create({
      project_id: p.id,
      name: 'app',
      role: 'code',
      remote: `https://github.com/acme/${slug}-app.git`,
      provider_access: true,
    });
    const role = await api('PATCH', `/projects/${slug}/config`, { integrations: { roles: { repo_host: 'hub' } } });
    expect(role.status, JSON.stringify(role.body)).toBe(200);
  }
  const lab = db.repos.projects.create({ slug: 'lab', name: 'lab', git_provider: 'none' } as never);
  const role = await api('PATCH', '/projects/lab/config', { integrations: { roles: { repo_host: 'hub' } } });
  expect(role.status, JSON.stringify(role.body)).toBe(200);
  labController = tokens.create({ scope: `controller:${lab.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

describe('an integration that is not the git provider of the project (VM-2270)', () => {
  const read = (repo: string) =>
    api('POST', '/integrations/hub/ops/pr.list', { args: { repo } }, labController).then((r) => r.status);
  const remote = 'https://github.com/acme/shop-app.git';

  it('serves a remote the owner set, also one a controller added once the owner sets it again', async () => {
    expect((await api('POST', '/projects/lab/repos', { name: 'mine', role: 'code', remote })).status).toBe(201);
    expect(await read('mine')).toBe(200);
    expect(
      (await api('POST', '/projects/lab/repos', { name: 'added', role: 'code', remote }, labController)).status,
    ).toBe(201);
    const refused = await api('POST', '/integrations/hub/ops/pr.list', { args: { repo: 'added' } }, labController);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain(`vibem repo set added --project lab --remote ${remote}`);
    const set = await api('PATCH', '/projects/lab/repos/added', { remote });
    expect(set.body.remote_trusted, JSON.stringify(set.body)).toBe(true);
    expect(await read('added')).toBe(200);
  });

  it('marks a repo name the owner set, not one a controller chose, until the owner sets it (VM-2272)', async () => {
    const name = async (repo: string) =>
      (await api('GET', `/projects/lab/repos/${repo}`)).body.name_trusted as boolean | undefined;
    expect((await api('POST', '/projects/lab/repos', { name: 'mine', role: 'code', remote })).status).toBe(201);
    expect(await name('mine')).toBe(true);
    const renamed = await api('PATCH', '/projects/lab/repos/mine', { name: 'theirs' }, labController);
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(await name('theirs')).toBe(false);
    // The remote is still the owner's; any other change of a controller leaves the mark alone.
    expect(renamed.body.remote_trusted).toBe(true);
    expect((await api('PATCH', '/projects/lab/repos/theirs', { name: 'theirs' }, labController)).status).toBe(200);
    expect(await name('theirs')).toBe(false);
    expect((await api('PATCH', '/projects/lab/repos/theirs', { name: 'theirs' })).status).toBe(200);
    expect(await name('theirs')).toBe(true);
    await api('PATCH', '/projects/lab/repos/theirs', { path: 'elsewhere' }, labController);
    expect(await name('theirs')).toBe(true);
  });

  it("does not take the owner's reference to another account's repo for its own repo of that name", async () => {
    const body = { name: 'lib', role: 'reference', remote: 'https://github.com/upstream/shop-app.git' };
    expect((await api('POST', '/projects/lab/repos', body)).status).toBe(201);
    expect(await read('lib')).toBe(400);
    expect(upstream).toEqual([]);
  });
});
