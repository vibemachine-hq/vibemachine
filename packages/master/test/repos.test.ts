// Repos per project (task 16, SPEC §4.2): CRUD, validation rules shared with project creation, provider
// provisioning, If-Match, events, scopes.
import type { Project, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider, GitProviderError } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let ctl: string;
let otherCtl: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  // SyncMusic-like layout (SPEC §4.2 example): workspace "internal" at ".", code repo "code" at "repo".
  const created = await call<Project>('POST', '/projects', {
    name: 'Sync Music',
    repos: [
      { name: 'internal', role: 'workspace' },
      { name: 'code', role: 'code', path: 'repo', push_allow: ['gitea'], push_deny: ['github'] },
    ],
  });
  expect(created.status).toBe(201);
  ctl = tokens.create({ scope: `controller:${created.body.id}` }).secret;
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, headers: res.headers };
}
type ErrorBody = { error: { code: string; message: string } };
const repos = async () =>
  (await call<{ items: Repo[] }>('GET', '/projects/sync-music/repos')).body.items.map((r) => r.name);

describe('the SyncMusic layout', () => {
  it('lists the workspace repo first with its rules', async () => {
    const list = await call<{ items: Repo[]; next_cursor: null }>('GET', '/projects/sync-music/repos');
    expect(list.body.items).toMatchObject([
      { name: 'internal', role: 'workspace', path: '.', readonly: false },
      {
        name: 'code',
        role: 'code',
        path: 'repo',
        push_allow: ['gitea'],
        push_deny: ['github'],
        default_branch: 'main',
        merge_to: 'main',
        agent_branch_pattern: 'vibem/run-{run}',
      },
    ]);
    expect(list.body.items[1]?.remote).toBe('http://git.fake/vibem/sync-music-code.git');
    const one = await call<Repo>('GET', '/projects/sync-music/repos/CODE');
    expect(one.body.name).toBe('code');
    expect(one.headers.etag).toBe(`"${one.body.version}"`);
    expect((await call('GET', '/projects/sync-music/repos/nope')).status).toBe(404);
  });
});

describe('add', () => {
  it('a code repo without a remote is created in the git provider; a reference repo keeps its remote, readonly', async () => {
    const lib = await call<Repo>('POST', '/projects/sync-music/repos', { name: 'lib', path: 'libs/core' });
    expect(lib.status).toBe(201);
    expect(lib.body).toMatchObject({
      role: 'code',
      path: 'libs/core',
      remote: 'http://git.fake/vibem/sync-music-lib.git',
    });
    expect(git.repos.has('sync-music-lib')).toBe(true);
    const ref = await call<Repo>('POST', '/projects/sync-music/repos', {
      name: 'upstream',
      role: 'reference',
      remote: 'https://example.org/up.git',
    });
    expect(ref.body).toMatchObject({ role: 'reference', readonly: true, path: 'upstream' });
    expect(git.repos.has('sync-music-upstream')).toBe(false);
    expect(await repos()).toEqual(['internal', 'code', 'lib', 'upstream']);
    const ev = mdb.repos.events.list({ types: ['repo.created'], limit: 10 });
    expect(ev.map((e) => (e.data as { repo: Repo }).repo.name)).toEqual(['upstream', 'lib']);
  });

  it('enforces the rules: one workspace, unique names, non-overlapping paths, reference needs a remote', async () => {
    const cases: [object, number, RegExp][] = [
      [{ name: 'ws2', role: 'workspace' }, 400, /exactly one workspace/],
      [{ name: 'Code' }, 409, /already has a repo named/],
      [{ name: 'x', path: 'repo' }, 400, /used twice/],
      [{ name: 'x', path: 'repo/sub' }, 400, /nested repos/],
      [{ name: 'x', path: 'REPO' }, 400, /used twice/],
      [{ name: 'x', path: '.vibemachine/x' }, 400, /reserved/],
      [{ name: 'x', path: 'a/.git/b' }, 400, /\.git/],
      [{ name: 'x', path: '../up' }, 400, /relative path/],
      [{ name: 'x', role: 'reference' }, 400, /needs a remote/],
      [{ name: 'bad name' }, 400, /letters, digits/],
      [{ name: 'a.git' }, 400, /\.git, \.wiki/],
      [{ name: 'Docs.Wiki' }, 400, /\.git, \.wiki/],
      [{ name: 'x', default_branch: 'a..b' }, 400, /invalid/],
      [{ name: 'x', agent_branch_pattern: 'agent/fixed' }, 400, /invalid/],
    ];
    for (const [body, status, message] of cases) {
      const res = await call<ErrorBody>('POST', '/projects/sync-music/repos', body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(JSON.stringify(res.body), JSON.stringify(body)).toMatch(message);
    }
    expect(await repos()).toEqual(['internal', 'code']);
  });

  it('a git provider failure leaves no repo row behind (409 on a name clash, 503 otherwise)', async () => {
    git.failWith = new GitProviderError('exists', 'repo exists');
    expect((await call('POST', '/projects/sync-music/repos', { name: 'lib' })).status).toBe(409);
    git.failWith = new GitProviderError('unavailable', 'down');
    expect((await call('POST', '/projects/sync-music/repos', { name: 'lib' })).status).toBe(503);
    expect(await repos()).toEqual(['internal', 'code']);
  });

  it('ambiguous remote names fall back to a hashed name; reserved names are rejected at project creation (task 191)', async () => {
    const ab = await call<Project>('POST', '/projects', { name: 'A B', repos: [{ name: 'c' }] });
    expect(ab.status).toBe(201);
    const a = await call<Project>('POST', '/projects', { name: 'A', repos: [{ name: 'b-c' }] });
    expect(a.status).toBe(201);
    const remoteOf = async (project: string, repo: string) =>
      (await call<Repo>('GET', `/projects/${project}/repos/${repo}`)).body.remote;
    expect(await remoteOf('a-b', 'c')).toBe('http://git.fake/vibem/a-b-c.git');
    expect(await remoteOf('a', 'b-c')).toMatch(/^http:\/\/git\.fake\/vibem\/a-b-c-[0-9a-f]{6}\.git$/);
    // Adding a repo later takes the same route.
    expect((await call<Repo>('POST', '/projects/a-b/repos', { name: 'd-e' })).status).toBe(201);
    const bad = await call<ErrorBody>('POST', '/projects', { name: 'R', repos: [{ name: 'x.atom' }] });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/\.git, \.wiki/);
  });
});

describe('update and remove', () => {
  it('PATCH validates like create, honours If-Match and announces the changed fields', async () => {
    const code = (await call<Repo>('GET', '/projects/sync-music/repos/code')).body;
    expect((await call('PATCH', '/projects/sync-music/repos/code', { path: 'a/.git' })).status).toBe(400);
    expect((await call('PATCH', '/projects/sync-music/repos/internal', { path: 'x' })).status).toBe(400);
    const stale = await call<ErrorBody>('PATCH', '/projects/sync-music/repos/code', { merge_to: 'dev' }, owner, {
      'if-match': `"${code.version + 5}"`,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    const ok = await call<Repo>(
      'PATCH',
      '/projects/sync-music/repos/code',
      { merge_to: 'dev', push_allow: ['gitea', 'backup'], path: 'repo' },
      owner,
      { 'if-match': `"${code.version}"` },
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ merge_to: 'dev', push_allow: ['gitea', 'backup'], version: code.version + 1 });
    const ev = mdb.repos.events.list({ types: ['repo.updated'], limit: 1 })[0];
    expect((ev?.data as { fields: string[] }).fields).toEqual(['push_allow', 'merge_to']);
    // A no-op PATCH changes nothing.
    expect((await call<Repo>('PATCH', '/projects/sync-music/repos/code', { merge_to: 'dev' })).body.version).toBe(
      code.version + 1,
    );
  });

  it('DELETE removes the row but keeps the remote; the workspace repo cannot be removed', async () => {
    expect((await call<ErrorBody>('DELETE', '/projects/sync-music/repos/internal')).status).toBe(409);
    expect(
      (await call('DELETE', '/projects/sync-music/repos/code', undefined, owner, { 'if-match': '"9"' })).status,
    ).toBe(409);
    expect((await call('DELETE', '/projects/sync-music/repos/code')).status).toBe(200);
    expect(await repos()).toEqual(['internal']);
    expect(git.repos.has('sync-music-code')).toBe(true);
    // The name and path are free again.
    expect(
      (
        await call('POST', '/projects/sync-music/repos', {
          name: 'code',
          path: 'repo',
          remote: 'https://example.com/x.git',
        })
      ).status,
    ).toBe(201);
  });
});

describe('provider access (task 414, VM-1364)', () => {
  const access = async (name: string) =>
    (await call<Repo>('GET', `/projects/sync-music/repos/${name}`)).body.provider_access;

  it("only remotes the project's provider hosts carry its access, whoever binds them", async () => {
    // The owner adds a remote on another host: no provider credential goes there.
    expect(
      (await call('POST', '/projects/sync-music/repos', { name: 'ext', remote: 'https://github.com/x/y.git' })).status,
    ).toBe(201);
    expect(await access('ext')).toBe(false);
    // Changing a provider repo's remote to another host drops its access; pointing it back (any spelling the provider
    // knows: clone URL, SSH URL) restores it.
    expect(await access('code')).toBe(true);
    expect(
      (
        await call('PATCH', '/projects/sync-music/repos/code', {
          remote: 'https://github.com/vibem/sync-music-code.git',
        })
      ).status,
    ).toBe(200);
    expect(await access('code')).toBe(false);
    expect(
      (
        await call('PATCH', '/projects/sync-music/repos/code', {
          remote: 'ssh://git@git.fake:2222/vibem/sync-music-code.git',
        })
      ).status,
    ).toBe(200);
    expect(await access('code')).toBe(true);
    expect(
      (await call('PATCH', '/projects/sync-music/repos/code', { remote: 'https://github.com/x/z.git' })).status,
    ).toBe(200);
    expect(
      (await call('PATCH', '/projects/sync-music/repos/code', { remote: 'http://git.fake/vibem/sync-music-code.git' }))
        .status,
    ).toBe(200);
    expect(await access('code')).toBe(true);
    // A provider repo of the same name on another host is not it.
    expect(
      (
        await call('PATCH', '/projects/sync-music/repos/ext', {
          remote: 'https://elsewhere.example.com/vibem/sync-music-code.git',
        })
      ).status,
    ).toBe(200);
    expect(await access('ext')).toBe(false);
    // A provider that cannot answer refuses the change instead of guessing; nothing is saved.
    git.failWith = new GitProviderError('unavailable', 'down');
    expect(
      (
        await call('PATCH', '/projects/sync-music/repos/ext', {
          remote: 'http://git.fake/vibem/sync-music-internal.git',
        })
      ).status,
    ).toBe(503);
    git.failWith = undefined;
    expect((await call<Repo>('GET', '/projects/sync-music/repos/ext')).body.remote).toBe(
      'https://elsewhere.example.com/vibem/sync-music-code.git',
    );
  });

  it('a new project keeps provider access only for owner-given remotes its provider hosts', async () => {
    const res = await call<Project>('POST', '/projects', {
      name: 'Bound',
      repos: [
        { name: 'workspace', role: 'workspace', remote: 'http://git.fake/vibem/sync-music-internal.git' },
        { name: 'ext', role: 'reference', remote: 'https://github.com/x/y.git' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const rows = (await call<{ items: Repo[] }>('GET', '/projects/bound/repos')).body.items;
    expect(Object.fromEntries(rows.map((r) => [r.name, r.provider_access]))).toEqual({ workspace: true, ext: false });
  });
});

describe('scopes', () => {
  it('a project controller manages its own repos only', async () => {
    expect((await call('GET', '/projects/sync-music/repos', undefined, ctl)).status).toBe(200);
    expect(
      (await call('POST', '/projects/sync-music/repos', { name: 'c2', remote: 'https://example.com/r.git' }, ctl))
        .status,
    ).toBe(201);
    // Remotes that would make the node run commands or read host paths are refused (task 235).
    for (const remote of ['ext::sh -c touch% /tmp/pwned', 'file:///home/user/.ssh', '/srv/other-project.git', 'r']) {
      const res = await call('POST', '/projects/sync-music/repos', { name: 'c3', remote }, ctl);
      expect(res.status, remote).toBe(400);
    }
    expect((await call('PATCH', '/projects/sync-music/repos/c2', { remote: '../x' }, ctl)).status).toBe(400);
    expect((await call('GET', '/projects/sync-music/repos', undefined, otherCtl)).status).toBe(403);
    expect((await call('DELETE', '/projects/sync-music/repos/c2', undefined, otherCtl)).status).toBe(403);
  });
});

describe('push token (task 330)', () => {
  it("issues a write token of the project's machine account for a provider repo, owner only; DELETE revokes it", async () => {
    const t = await call<{ remote: string; username: string; token: string; branch: string }>(
      'POST',
      '/projects/sync-music/repos/internal/push-token',
    );
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body).toMatchObject({
      remote: 'http://git.fake/vibem/sync-music-internal.git',
      branch: 'main',
      push_branch: expect.stringMatching(/^vibem\/import-\d{8}T\d{6}$/),
      username: expect.any(String),
      // The project's commit identity for the import commit (VM-1337).
      identity: { name: 'VibeMachine agent', email: 'agent@vibemachine.invalid' },
    });
    expect(t.body.token).toBeTruthy();
    const account = git.principals.get(t.body.username) ?? [...git.principals.values()][0];
    expect([...account!.tokens.keys()]).toContain('vibem-owner-push');
    // The account keeps its access to the project's other provider repos (runs may be using them, task 508).
    expect(account!.access.get('sync-music-internal')).toBe('write');
    expect(account!.access.get('sync-music-code')).toBe('write');
    expect((await call('POST', '/projects/sync-music/repos/internal/push-token', undefined, ctl)).status).toBe(403);
    const gone = await call('DELETE', '/projects/sync-music/repos/internal/push-token');
    expect(gone.body).toEqual({ revoked: true, merge: null });
    expect((await call('DELETE', '/projects/sync-music/repos/internal/push-token?merge=main')).status).toBe(400);
    expect([...account!.tokens.keys()]).not.toContain('vibem-owner-push');
    // Not for repos outside the provider.
    await call('POST', '/projects/sync-music/repos', {
      name: 'up',
      role: 'reference',
      remote: 'https://example.org/up.git',
    });
    expect((await call('POST', '/projects/sync-music/repos/up/push-token')).status).toBe(409);
  });
});

describe('remote checks on add and change (task VM-69)', () => {
  it('default branch from the remote HEAD; warnings for an empty remote or a missing branch; never stored', async () => {
    const infos: Record<string, { head: string | null; heads: Record<string, string> } | Error> = {
      'https://git.example/empty.git': { head: null, heads: {} },
      'https://git.example/trunk.git': { head: 'trunk', heads: { trunk: 'a'.repeat(40), dev: 'b'.repeat(40) } },
      'https://git.example/dev-only.git': { head: 'dev', heads: { dev: 'b'.repeat(40) } },
      'https://git.example/down.git': new Error('unreachable'),
    };
    const seen: { url: string; username: string }[] = [];
    const app2 = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens: new TokenService({ repos: mdb.repos }),
      git,
      remoteInfo: (url, cred) => {
        seen.push({ url, username: cred.username });
        const i = infos[url];
        return i instanceof Error || !i ? Promise.reject(i ?? new Error('?')) : Promise.resolve(i);
      },
    });
    const post = async (body: object) => {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/v1/projects/sync-music/repos',
        headers: { authorization: `Bearer ${owner}` },
        payload: body,
      });
      return { status: res.statusCode, body: res.json() as Repo };
    };
    try {
      const empty = await post({ name: 'internal2', remote: 'https://git.example/empty.git' });
      expect(empty.status).toBe(201);
      expect(empty.body).toMatchObject({ default_branch: 'main', merge_to: 'main' });
      expect(empty.body.warnings).toEqual([
        { code: 'remote_empty', message: expect.stringContaining('merge creates main') },
      ]);
      // Not stored: a read has no warnings.
      expect(mdb.repos.repos.get(empty.body.id)).not.toHaveProperty('warnings');

      const trunk = await post({ name: 'trunk', remote: 'https://git.example/trunk.git' });
      expect(trunk.body).toMatchObject({ default_branch: 'trunk', merge_to: 'trunk' });
      expect(trunk.body.warnings).toBeUndefined();

      const missing = await post({ name: 'dev', remote: 'https://git.example/dev-only.git', default_branch: 'main' });
      expect(missing.body.default_branch).toBe('main');
      expect(missing.body.warnings).toEqual([
        { code: 'branch_missing', message: expect.stringContaining('no main branch (it has dev)') },
      ]);
      const ref = await post({ name: 'docs', role: 'reference', remote: 'https://git.example/empty.git' });
      expect(ref.body.warnings?.[0]?.message).toMatch(/runs see an empty directory/);

      // An unreachable remote: added, no warning, default main; ssh remotes are not checked.
      const down = await post({ name: 'down', remote: 'https://git.example/down.git' });
      expect([down.status, down.body.default_branch, down.body.warnings]).toEqual([201, 'main', undefined]);
      const before = seen.length;
      expect((await post({ name: 'ssh', remote: 'git@host.example:me/app.git' })).status).toBe(201);
      expect(seen.length).toBe(before);
      // No credential is sent to a remote that is not the provider's and has none of its own.
      expect(seen.every((s) => s.username === '')).toBe(true);

      // Changing the merge branch to one the remote lacks warns too.
      const patched = await app2.inject({
        method: 'PATCH',
        url: '/api/v1/projects/sync-music/repos/trunk',
        headers: { authorization: `Bearer ${owner}` },
        payload: { merge_to: 'release' },
      });
      expect((patched.json() as Repo).warnings?.[0]).toMatchObject({ code: 'branch_missing' });
    } finally {
      await app2.close();
    }
  });
});

it("a controller's public repo waits for the owner, a private one does not (VM-3117)", async () => {
  const add = (name: string, visibility: string) =>
    call('POST', '/projects/sync-music/repos', { name, visibility }, ctl);
  const res = await add('site', 'public');
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(res.body)).toContain('confirmation');
  expect(git.repos.has('sync-music-site')).toBe(false);
  expect((await add('tools', 'private')).status).toBe(201);
  expect(git.repos.get('sync-music-tools')).toMatchObject({ private: true });
});
