import { describe, expect, it } from 'vitest';
import { createGitProvider } from './factory.js';
import { FakeGitProvider } from './fake.js';
import { fetchFailure, type FetchLike } from './fetch.js';
import { GiteaProvider } from './gitea.js';
import {
  createProjectRemote,
  machineUsername,
  remoteRepoName,
  remoteRepoNameCandidates,
  RESERVED_REPO_SUFFIX,
} from './naming.js';
import { GitProviderError, NoGitProvider } from './provider.js';

const ADMIN_TOKEN = 'admin-secret-token-0123456789';

interface Call {
  method: string;
  path: string;
  auth: string;
  body: unknown;
}

/** Scripted Gitea: handlers keyed by `METHOD /path` (path without `/api/v1` and query). */
function scripted(handlers: Record<string, (c: Call) => [number, unknown?]>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v1/, '');
    const headers = init.headers as Record<string, string>;
    const call: Call = {
      method: init.method ?? 'GET',
      path: path + u.search,
      auth: headers.authorization ?? '',
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const h = handlers[`${call.method} ${path}`];
    const [status, body] = h ? h(call) : [404, { message: 'not found' }];
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}

const repoJson = (owner: string, name: string) => ({
  name,
  full_name: `${owner}/${name}`,
  owner: { login: owner },
  clone_url: `http://gitea/${owner}/${name}.git`,
  ssh_url: `git@gitea:${owner}/${name}.git`,
  html_url: `http://gitea/${owner}/${name}`,
  default_branch: 'main',
  private: true,
  empty: true,
});

const base = {
  'GET /user': (): [number, unknown] => [200, { login: 'admin', is_admin: true }],
  'GET /orgs/vibem': (): [number, unknown] => [200, { username: 'vibem' }],
  'GET /version': (): [number, unknown] => [200, { version: '1.22.3' }],
};

function provider(fetchFn: FetchLike, owner: string | null = 'vibem', token: string | null = ADMIN_TOKEN) {
  return new GiteaProvider({
    url: 'http://gitea:3000/',
    ...(owner === null ? {} : { owner }),
    token: () => token ?? undefined,
    fetch: fetchFn,
  });
}

describe('naming (task 14)', () => {
  it('derives remote repo names and machine users', () => {
    expect(remoteRepoName('sync-music', 'code')).toBe('sync-music-code');
    expect(remoteRepoName('sync-music', 'Work Space!')).toBe('sync-music-work-space');
    expect(machineUsername('sync-music')).toBe('vibem-sync-music');
    const long = 'a'.repeat(64);
    expect(machineUsername(long)).toHaveLength(40);
    expect(machineUsername(long)).not.toBe(machineUsername(`${'a'.repeat(63)}b`));
    expect(remoteRepoName(long, 'b'.repeat(60)).length).toBeLessThanOrEqual(100);
    expect(() => remoteRepoName('', '!!')).toThrow();
  });

  it('the hashed fallback name tells ambiguous (project, repo) pairs apart (task 191)', () => {
    const [a0, a1] = remoteRepoNameCandidates('a-b', 'c');
    const [b0, b1] = remoteRepoNameCandidates('a', 'b-c');
    expect(a0).toBe('a-b-c');
    expect(b0).toBe('a-b-c');
    expect(a1).toMatch(/^a-b-c-[0-9a-f]{6}$/);
    expect(b1).toMatch(/^a-b-c-[0-9a-f]{6}$/);
    expect(a1).not.toBe(b1);
    expect(remoteRepoNameCandidates('a-b', 'C')[1]).toBe(a1);
    const long = remoteRepoNameCandidates('a'.repeat(64), 'b'.repeat(63));
    expect(long[1]!.length).toBeLessThanOrEqual(100);
    expect(long[1]).not.toBe(long[0]);
    for (const n of ['a.git', 'X.GIT', 'docs.wiki', 'feed.rss', 'feed.atom'])
      expect(RESERVED_REPO_SUFFIX.test(n)).toBe(true);
    for (const n of ['git', 'a.gitx', 'wiki', 'a-git']) expect(RESERVED_REPO_SUFFIX.test(n)).toBe(false);
  });

  it('createProjectRemote falls back to the hashed name when <slug>-<repo> is taken (task 191)', async () => {
    const git = new FakeGitProvider();
    const opts = { description: 'd', defaultBranch: 'main' };
    const first = await createProjectRemote(git, 'a-b', 'c', opts);
    const second = await createProjectRemote(git, 'a', 'b-c', opts);
    expect(first.name).toBe('a-b-c');
    expect(second.name).toBe(remoteRepoNameCandidates('a', 'b-c')[1]);
    await createProjectRemote(git, 'x', 'y', opts);
    await createProjectRemote(git, 'x', 'y', opts);
    await expect(createProjectRemote(git, 'x', 'y', opts)).rejects.toMatchObject({ code: 'exists' });
    git.failWith = new GitProviderError('unavailable', 'down');
    await expect(createProjectRemote(git, 'p', 'q', opts)).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('GiteaProvider (task 14)', () => {
  it('creates a repo under an organisation with the admin token', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'POST /orgs/vibem/repos': (c) => [201, repoJson('vibem', (c.body as { name: string }).name)],
    });
    const repo = await provider(fetchFn).createRepo({ name: 'p-code', description: 'Code' });
    expect(repo).toMatchObject({ owner: 'vibem', fullName: 'vibem/p-code', defaultBranch: 'main', private: true });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.auth).toBe(`token ${ADMIN_TOKEN}`);
    expect(post?.body).toEqual({
      name: 'p-code',
      description: 'Code',
      private: true,
      auto_init: false,
      default_branch: 'main',
    });
  });

  it('creates under the token user or another user via the admin API', async () => {
    const own = scripted({
      'GET /user': () => [200, { login: 'admin', is_admin: true }],
      'GET /users/admin': () => [200, { login: 'admin' }],
      'POST /user/repos': () => [201, repoJson('admin', 'x')],
    });
    expect((await provider(own.fetchFn, null).createRepo({ name: 'x' })).owner).toBe('admin');
    const other = scripted({
      'GET /user': () => [200, { login: 'admin', is_admin: true }],
      'GET /users/bob': () => [200, { login: 'bob' }],
      'POST /admin/users/bob/repos': () => [201, repoJson('bob', 'x')],
    });
    expect((await provider(other.fetchFn, 'bob').createRepo({ name: 'x' })).owner).toBe('bob');
  });

  it('maps conflicts, missing repos, deletes and unknown owners', async () => {
    const { fetchFn } = scripted({
      ...base,
      'POST /orgs/vibem/repos': () => [409, { message: 'repository already exists' }],
      'GET /repos/vibem/there': () => [200, repoJson('vibem', 'there')],
      'DELETE /repos/vibem/there': () => [204],
    });
    const p = provider(fetchFn);
    await expect(p.createRepo({ name: 'there' })).rejects.toMatchObject({ code: 'exists' });
    expect(await p.getRepo('missing')).toBeNull();
    expect((await p.getRepo('there'))?.name).toBe('there');
    expect(await p.deleteRepo('there')).toBe(true);
    expect(await p.deleteRepo('missing')).toBe(false);
    await expect(provider(fetchFn, 'ghost').getRepo('x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('fails clearly without a token or when unreachable, never echoing the token', async () => {
    const { fetchFn } = scripted(base);
    await expect(provider(fetchFn, 'vibem', null).getRepo('x')).rejects.toMatchObject({
      code: 'not_configured',
    });
    const refused = scripted({ 'GET /orgs/vibem': () => [401, { message: 'token is required' }] });
    const err = await provider(refused.fetchFn)
      .getRepo('x')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitProviderError);
    expect((err as GitProviderError).code).toBe('unauthorized');
    const down: FetchLike = () => Promise.reject(new TypeError(`fetch failed ${ADMIN_TOKEN}`));
    const e2 = (await provider(down)
      .getRepo('x')
      .catch((e: unknown) => e)) as GitProviderError;
    expect(e2.code).toBe('unavailable');
    expect(e2.message).not.toContain(ADMIN_TOKEN);
  });

  it('check() reports version and owner, or the error', async () => {
    const { fetchFn } = scripted(base);
    expect(await provider(fetchFn).check()).toEqual({
      kind: 'gitea',
      ok: true,
      url: 'http://gitea:3000',
      version: '1.22.3',
      owner: 'vibem',
      mode: 'admin',
      degraded: [],
    });
    const down: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    const status = await provider(down).check();
    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/unreachable/);
  });

  it('issues a repo-scoped token through a machine account', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'POST /admin/users': () => [422, { message: 'user already exists' }],
      'PATCH /admin/users/vibem-proj': () => [200, {}],
      'PUT /repos/vibem/proj-workspace/collaborators/vibem-proj': () => [204],
      'PUT /repos/vibem/proj-lib/collaborators/vibem-proj': () => [204],
      'GET /user/repos': () => [
        200,
        [repoJson('vibem', 'proj-workspace'), repoJson('vibem', 'old-repo'), repoJson('someone', 'fork')],
      ],
      'DELETE /repos/vibem/old-repo/collaborators/vibem-proj': () => [204],
      'GET /users/vibem-proj/tokens': () => [
        200,
        [
          { id: 7, name: 'vibem-runs' },
          { id: 8, name: 'other' },
        ],
      ],
      'DELETE /users/vibem-proj/tokens/7': () => [204],
      'POST /users/vibem-proj/tokens': () => [201, { id: 9, name: 'vibem-runs', sha1: 'new-token-sha' }],
    });
    const token = await provider(fetchFn).issueScopedToken({
      principal: 'proj',
      tokenName: 'vibem-runs',
      repos: [
        { name: 'proj-workspace', access: 'write' },
        { name: 'proj-lib', access: 'read' },
      ],
    });
    expect(token).toEqual({ username: 'vibem-proj', tokenName: 'vibem-runs', token: 'new-token-sha' });

    const patch = calls.find((c) => c.method === 'PATCH');
    const password = (patch?.body as { password: string }).password;
    expect(password.length).toBeGreaterThanOrEqual(20);
    const basic = `Basic ${Buffer.from(`vibem-proj:${password}`).toString('base64')}`;
    // Token management uses the machine account's basic auth; admin calls use the admin token.
    for (const c of calls.filter(
      (c) => c.path.startsWith('/users/vibem-proj/tokens') || c.path.startsWith('/user/repos'),
    )) {
      expect(c.auth).toBe(basic);
    }
    expect(calls.find((c) => c.path.includes('/collaborators/') && c.method === 'PUT')?.auth).toBe(
      `token ${ADMIN_TOKEN}`,
    );
    expect(calls.filter((c) => c.method === 'PUT').map((c) => [c.path, c.body])).toEqual([
      ['/repos/vibem/proj-workspace/collaborators/vibem-proj', { permission: 'write' }],
      ['/repos/vibem/proj-lib/collaborators/vibem-proj', { permission: 'read' }],
    ]);
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/repos/vibem/old-repo/collaborators/vibem-proj',
      '/users/vibem-proj/tokens/7',
    ]);
    const created = calls.find((c) => c.method === 'POST' && c.path === '/users/vibem-proj/tokens');
    expect(created?.body).toEqual({
      name: 'vibem-runs',
      scopes: ['write:repository', 'write:issue', 'read:user'],
    });
    // The generated password never leaves in an error or the token response.
    expect(JSON.stringify(token)).not.toContain(password);
  });

  it('a read-scoped token for a write collaborator, and revoking tokens by label (task 238)', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'POST /admin/users': () => [422, { message: 'user already exists' }],
      'PATCH /admin/users/vibem-proj': () => [200, {}],
      'PUT /repos/vibem/proj-workspace/collaborators/vibem-proj': () => [204],
      'GET /user/repos': () => [200, [repoJson('vibem', 'proj-workspace')]],
      'GET /users/vibem-proj/tokens': () => [
        200,
        [
          { id: 7, name: 'vibem-runs' },
          { id: 8, name: 'vibem-runs-push' },
          { id: 9, name: 'other' },
        ],
      ],
      'DELETE /users/vibem-proj/tokens/7': () => [204],
      'DELETE /users/vibem-proj/tokens/8': () => [204],
      'POST /users/vibem-proj/tokens': () => [201, { id: 10, name: 'vibem-runs', sha1: 'read-sha' }],
    });
    const git = provider(fetchFn);
    await git.issueScopedToken({
      principal: 'proj',
      tokenName: 'vibem-runs',
      scope: 'read',
      repos: [{ name: 'proj-workspace', access: 'write' }],
    });
    const created = calls.find((c) => c.method === 'POST' && c.path === '/users/vibem-proj/tokens');
    expect(created?.body).toEqual({ name: 'vibem-runs', scopes: ['read:repository', 'read:issue', 'read:user'] });
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ permission: 'write' });

    calls.length = 0;
    await git.revokeScopedTokens('proj', ['vibem-runs', 'vibem-runs-push']);
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/users/vibem-proj/tokens/7',
      '/users/vibem-proj/tokens/8',
    ]);
    // A principal without an account: nothing to revoke.
    const { fetchFn: none } = scripted({ ...base, 'PATCH /admin/users/vibem-gone': () => [404, {}] });
    await expect(provider(none).revokeScopedTokens('gone', ['vibem-runs'])).resolves.toBeUndefined();
  });

  it('revokes a principal by deleting its machine account', async () => {
    const { calls, fetchFn } = scripted({ ...base, 'DELETE /admin/users/vibem-proj': () => [204] });
    expect(await provider(fetchFn).revokePrincipal('proj')).toBe(true);
    expect(calls.at(-1)?.path).toBe('/admin/users/vibem-proj?purge=true');
    expect(await provider(fetchFn).revokePrincipal('gone')).toBe(false);
  });

  it('reads a machine account with the admin token only, never resetting its password (task VM-795)', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /users/vibem-proj': () => [200, { login: 'vibem-proj', created: '2026-12-01T10:00:00Z' }],
      'GET /users/vibem-gone': () => [404, {}],
    });
    const p = provider(fetchFn);
    expect(await p.machineAccount('proj')).toEqual({
      username: 'vibem-proj',
      exists: true,
      createdAt: '2026-12-01T10:00:00Z',
      tokens: null,
    });
    expect(await p.machineAccount('gone')).toMatchObject({ username: 'vibem-gone', exists: false });
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  it('rejects a non-http URL', () => {
    expect(() => new GiteaProvider({ url: 'ftp://x', token: () => 't' })).toThrow(GitProviderError);
    expect(() => new GiteaProvider({ url: 'not a url', token: () => 't' })).toThrow(GitProviderError);
  });
});

describe('GiteaProvider regular mode: a non-admin token (VM-64)', () => {
  const regular = (extra: Record<string, (c: Call) => [number, unknown?]> = {}) =>
    scripted({
      'GET /version': () => [200, { version: '1.22.3' }],
      'GET /user': () => [200, { login: 'dev', is_admin: false }],
      'GET /orgs/dev': () => [404, { message: 'not found' }],
      'GET /users/dev': () => [200, { login: 'dev' }],
      ...extra,
    });

  it('check() is ok, reports regular mode and what is degraded; capabilities drop per-run tokens', async () => {
    const { fetchFn } = regular();
    const p = provider(fetchFn, null);
    const status = await p.check();
    expect(status).toMatchObject({ ok: true, mode: 'regular', owner: 'dev', version: '1.22.3' });
    expect(status.degraded?.join(' ')).toMatch(/per-run Gitea tokens/);
    expect(p.capabilities).toMatchObject({ repos: true, scopedTokens: false, branchProtection: true, merge: true });
    const admin = provider(scripted(base).fetchFn);
    expect(await admin.check()).toMatchObject({ ok: true, mode: 'admin', degraded: [] });
    expect(admin.capabilities.scopedTokens).toBe(true);
  });

  it('a token that loses admin rights is noticed on the next check', async () => {
    let isAdmin = true;
    const { fetchFn } = scripted({ ...base, 'GET /user': () => [200, { login: 'admin', is_admin: isAdmin }] });
    const p = provider(fetchFn);
    expect((await p.check()).mode).toBe('admin');
    isAdmin = false;
    expect((await p.check()).mode).toBe('regular');
    expect(p.capabilities.scopedTokens).toBe(false);
  });

  it('creates repos for the token user, protects branches for it and merges through a pull request', async () => {
    const { calls, fetchFn } = regular({
      'POST /user/repos': (c) => [201, repoJson('dev', (c.body as { name: string }).name)],
      'GET /repos/dev/p-code/branch_protections': () => [200, []],
      'POST /repos/dev/p-code/branch_protections': () => [201, {}],
      'GET /repos/dev/p-code/branches/main': () => [200, { commit: { id: 'b1' } }],
      'GET /repos/dev/p-code/branches/vibem%2Frun-1': () => [200, { commit: { id: 'h1' } }],
      'POST /repos/dev/p-code/pulls': () => [201, { number: 7 }],
      'GET /repos/dev/p-code/pulls/7/commits': () => [200, [{ sha: 'h1' }]],
      'POST /repos/dev/p-code/pulls/7/merge': () => [200],
    });
    const p = provider(fetchFn, null);
    expect(await p.createRepo({ name: 'p-code' })).toMatchObject({ fullName: 'dev/p-code' });
    await p.protectBranches({ repo: 'p-code', branches: ['main'] });
    const rule = calls.find((c) => c.method === 'POST' && c.path.endsWith('/branch_protections'))?.body;
    expect(rule).toMatchObject({ push_whitelist_usernames: ['dev'], merge_whitelist_usernames: ['dev'] });
    expect(await p.mergeBranch({ repo: 'p-code', head: 'vibem/run-1', base: 'main', title: 'm' })).toMatchObject({
      status: 'fast_forward',
    });
    expect(calls.some((c) => c.path.startsWith('/admin/'))).toBe(false);
  });

  it('refuses admin-only operations clearly and never calls the admin API', async () => {
    const { calls, fetchFn } = regular({ 'GET /users/someone': () => [200, { login: 'someone' }] });
    const p = provider(fetchFn, null);
    await expect(
      p.issueScopedToken({ principal: 'shop', repos: [{ name: 'shop-code', access: 'read' }], tokenName: 'run-1' }),
    ).rejects.toMatchObject({ code: 'unauthorized', message: expect.stringMatching(/site-admin token.*regular mode/) });
    await p.revokeScopedTokens('shop', ['run-1']);
    expect(await p.revokePrincipal('shop')).toBe(false);
    expect(await p.machineAccount('shop')).toBeNull();
    await expect(provider(fetchFn, 'someone').createRepo({ name: 'x' })).rejects.toMatchObject({
      code: 'unauthorized',
      message: expect.stringContaining('creating repos for the user someone'),
    });
    expect(calls.some((c) => c.path.startsWith('/admin/') || c.method !== 'GET')).toBe(false);
  });
});

describe('GiteaProvider.mergeBranch on an empty repo (VM-69)', () => {
  it('creates the missing base branch at the head; a missing head stays missing', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /repos/vibem/shop-code/branches/main': () => [404, { message: 'not found' }],
      'GET /repos/vibem/shop-code/branches/vibem%2Frun-1': () => [200, { commit: { id: 'abc123' } }],
      'POST /repos/vibem/shop-code/branches': () => [201, { name: 'main' }],
      'GET /repos/vibem/shop-code': () => [200, repoJson('vibem', 'shop-code')],
      'DELETE /repos/vibem/shop-code/branches/vibem%2Frun-1': () => [204],
    });
    const p = provider(fetchFn);
    expect(
      await p.mergeBranch({ repo: 'shop-code', head: 'vibem/run-1', base: 'main', title: 'm', deleteHead: true }),
    ).toEqual({ status: 'fast_forward', sha: 'abc123' });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      new_branch_name: 'main',
      old_branch_name: 'vibem/run-1',
    });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.path.includes('/pulls'))).toBe(false);
    expect(await p.mergeBranch({ repo: 'shop-code', head: 'nope', base: 'main', title: 'm' })).toMatchObject({
      status: 'missing',
      message: expect.stringContaining('nope'),
    });
    // main is the default branch already: it is not set again.
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('the run branch became the default: the base takes its place before it is deleted (VM-3177)', async () => {
    const R = '/repos/vibem/shop-code';
    const input = { repo: 'shop-code', head: 'vibem/run-1', base: 'main', title: 'm', deleteHead: true };
    let defaultBranch = 'vibem/run-1';
    let main = false;
    let allowed = true;
    const { calls, fetchFn } = scripted({
      ...base,
      [`GET ${R}/branches/main`]: () => (main ? [200, { commit: { id: 'abc123' } }] : [404, { message: 'not found' }]),
      [`GET ${R}/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'abc123' } }],
      [`GET ${R}/compare/main...vibem%2Frun-1`]: () => [200, { total_commits: 0 }],
      [`POST ${R}/branches`]: () => [201, { name: 'main' }],
      [`GET ${R}`]: () => [200, { ...repoJson('vibem', 'shop-code'), default_branch: defaultBranch }],
      [`PATCH ${R}`]: (c) => {
        if (!allowed) return [403, { message: 'no admin right' }];
        defaultBranch = (c.body as { default_branch: string }).default_branch;
        return [200, {}];
      },
      [`DELETE ${R}/branches/vibem%2Frun-1`]: () =>
        defaultBranch === 'vibem/run-1' ? [403, { message: 'can not delete default branch' }] : [204],
    });
    const p = provider(fetchFn);
    expect(await p.mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'abc123' });
    expect(defaultBranch).toBe('main');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);

    // Merged on review before: the run-end cleanup does the same.
    defaultBranch = 'vibem/run-1';
    main = true;
    expect(await p.deleteMergedBranch({ repo: 'shop-code', branch: 'vibem/run-1', base: 'main' })).toBe('deleted');
    expect(defaultBranch).toBe('main');

    // Without the right to change it, the merge still counts and says what is left.
    defaultBranch = 'vibem/run-1';
    main = false;
    allowed = false;
    expect(await p.mergeBranch(input)).toEqual({
      status: 'fast_forward',
      sha: 'abc123',
      cleanup: expect.stringContaining('no admin right'),
    });
  });
});

describe('GiteaProvider.branchPushAccess (VM-2184)', () => {
  it("reads protected and user_can_push of the token's user from the branch; a missing branch is null", async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /repos/vibem/shop-code/branches/main': () => [
        200,
        { name: 'main', protected: true, user_can_push: false, effective_branch_protection_name: 'main' },
      ],
      'GET /repos/vibem/shop-code/branches/dev': () => [200, { name: 'dev', protected: false, user_can_push: true }],
      'GET /repos/vibem/shop-code/branches/gone': () => [404, { message: 'not found' }],
    });
    const p = provider(fetchFn);
    expect(await p.branchPushAccess('shop-code', 'main')).toEqual({ protected: true, canPush: false, rule: 'main' });
    expect(await p.branchPushAccess('shop-code', 'dev')).toEqual({ protected: false, canPush: true });
    expect(await p.branchPushAccess('shop-code', 'gone')).toBeNull();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('createGitProvider (task 14)', () => {
  const env = {
    gitProvider: 'gitea' as const,
    giteaUrl: 'http://gitea:3000',
    giteaOwner: 'vibem',
    giteaTokenSecret: 'GITEA_ADMIN_TOKEN',
  };

  it('returns NoGitProvider without a URL, failing with not_configured', async () => {
    const p = createGitProvider({ ...env, gitProvider: 'none' }, undefined);
    expect(p).toBeInstanceOf(NoGitProvider);
    expect((await p.check()).ok).toBe(false);
    await expect(p.createRepo({ name: 'x' })).rejects.toMatchObject({ code: 'not_configured' });
  });

  it('reads the admin token from the vault on each call', async () => {
    const { calls, fetchFn } = scripted({ ...base, 'GET /repos/vibem/x': () => [200, repoJson('vibem', 'x')] });
    const box: { stored?: string } = {};
    const vault = {
      reveal: (name: string) => {
        if (name !== 'GITEA_ADMIN_TOKEN' || !box.stored) throw new Error('secret not found');
        return box.stored;
      },
    };
    const p = createGitProvider(env, vault, { fetch: fetchFn });
    await expect(p.getRepo('x')).rejects.toMatchObject({ code: 'not_configured' });
    box.stored = 'later-token';
    expect((await p.getRepo('x'))?.name).toBe('x');
    expect(calls.at(-1)?.auth).toBe('token later-token');
  });
});

describe('FakeGitProvider (task 14)', () => {
  it('records repos, scoped tokens and failures', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'a' });
    await expect(git.createRepo({ name: 'a' })).rejects.toMatchObject({ code: 'exists' });
    await expect(
      git.issueScopedToken({ principal: 'p', tokenName: 't', repos: [{ name: 'nope', access: 'read' }] }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const t = await git.issueScopedToken({ principal: 'p', tokenName: 't', repos: [{ name: 'a', access: 'write' }] });
    expect(t.username).toBe('vibem-p');
    expect(git.principals.get('vibem-p')?.access.get('a')).toBe('write');
    expect(await git.revokePrincipal('p')).toBe(true);
    git.failWith = new GitProviderError('unavailable', 'down');
    await expect(git.getRepo('a')).rejects.toMatchObject({ code: 'unavailable' });
    expect((await git.check()).ok).toBe(false);
  });
});

describe('fetchFailure (task 415)', () => {
  const failed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  it('names the socket cause instead of the error class', () => {
    expect(fetchFailure(failed('ECONNREFUSED'), 10_000)).toBe('connection refused');
    expect(fetchFailure(failed('ENOTFOUND'), 10_000)).toBe('DNS lookup failed');
    expect(fetchFailure(failed('DEPTH_ZERO_SELF_SIGNED_CERT'), 10_000)).toMatch(/^TLS certificate error/);
    expect(fetchFailure(Object.assign(new Error('x'), { name: 'TimeoutError' }), 10_000)).toBe('timed out after 10 s');
    expect(fetchFailure(new TypeError('fetch failed'), 10_000)).toBe('request failed');
  });

  it('GiteaProvider reports it in the unavailable error', async () => {
    const git = new GiteaProvider({
      url: 'http://g.invalid',
      owner: 'o',
      token: () => 't',
      fetch: () => Promise.reject(failed('ECONNREFUSED')),
    });
    await expect(git.getRepo('x')).rejects.toThrow(/^Gitea unreachable \(GET \/\S+: connection refused\)$/);
  });
});

describe('GiteaProvider.mergeBranch fast-forward vs merge commit (VM-137)', () => {
  const R = '/repos/vibem/shop-code';
  /** A pull request for vibem/run-1 → main; `compare` answers how many commits main has that the head lacks. */
  function gitea(opts: { behind: number | null; ff: [number, unknown][]; merge: [number, unknown] }) {
    let ffCalls = 0;
    return scripted({
      ...base,
      [`GET ${R}/branches/main`]: () => [200, { commit: { id: 'base0' } }],
      [`GET ${R}/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'head1' } }],
      [`GET ${R}/compare/vibem%2Frun-1...main`]: () =>
        opts.behind === null ? [404, { message: 'not found' }] : [200, { total_commits: opts.behind }],
      [`POST ${R}/pulls`]: () => [201, { number: 7 }],
      [`GET ${R}/pulls/7/commits`]: () => [200, [{ sha: 'head1' }]],
      [`GET ${R}/pulls/7`]: () => [200, { mergeable: false, merged: false }],
      [`PATCH ${R}/pulls/7`]: () => [200, { state: 'closed' }],
      [`GET ${R}/pulls/7/files`]: () => [200, [{ filename: 'a.txt' }]],
      [`POST ${R}/pulls/7/merge`]: (c) => {
        if ((c.body as { Do: string }).Do === 'merge') return opts.merge;
        return opts.ff[Math.min(ffCalls++, opts.ff.length - 1)]!;
      },
    });
  }
  const dos = (calls: Call[]) =>
    calls.filter((c) => c.path.endsWith('/pulls/7/merge')).map((c) => (c.body as { Do: string }).Do);
  const input = { repo: 'shop-code', head: 'vibem/run-1', base: 'main', title: 'm' };
  const tryLater: [number, unknown] = [405, { message: 'Please try again later' }];

  it('a fast-forwardable branch waits out "try again later" and never becomes a merge commit', async () => {
    // Gitea would accept a merge commit at once: the old code took it as soon as fast-forward was refused.
    const { calls, fetchFn } = gitea({ behind: 0, ff: [tryLater, tryLater, [200, null]], merge: [200, null] });
    expect(await provider(fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'base0' });
    expect(dos(calls)).toEqual(['fast-forward-only', 'fast-forward-only', 'fast-forward-only']);
  });

  it('a branch that cannot be deleted after the merge is a warning of the merge (VM-3177)', async () => {
    const { calls, fetchFn } = gitea({ behind: 0, ff: [[200, null]], merge: [200, null] });
    const r = await provider(fetchFn).mergeBranch({ ...input, deleteHead: true });
    expect(r).toEqual({ status: 'fast_forward', sha: 'base0', cleanup: expect.any(String) });
    expect(calls.find((c) => c.path.endsWith('/pulls/7/merge'))?.body).toMatchObject({
      delete_branch_after_merge: false,
    });
  });

  it('a diverged branch gets a merge commit without a fast-forward attempt', async () => {
    const { calls, fetchFn } = gitea({ behind: 2, ff: [[200, null]], merge: [200, null] });
    expect(await provider(fetchFn).mergeBranch(input)).toMatchObject({ status: 'merged' });
    expect(dos(calls)).toEqual(['merge']);
  });

  it('base moved after the check: the diverging fast-forward answer switches to a merge commit', async () => {
    const { calls, fetchFn } = gitea({
      behind: 0,
      ff: [[500, { message: 'DivergingFastForwardOnly' }]],
      merge: [200, null],
    });
    expect(await provider(fetchFn).mergeBranch(input)).toMatchObject({ status: 'merged' });
    expect(dos(calls)).toEqual(['fast-forward-only', 'merge']);
  });

  it('compare unavailable: fast-forward first, then a merge commit (as before)', async () => {
    const { calls, fetchFn } = gitea({
      behind: null,
      ff: [[500, { message: 'DivergingFastForwardOnly' }]],
      merge: [200, null],
    });
    expect(await provider(fetchFn).mergeBranch(input)).toMatchObject({ status: 'merged' });
    expect(dos(calls)).toEqual(['fast-forward-only', 'merge']);
  });

  it('reuses only an open pull request of the repo itself (VM-2413)', async () => {
    const pr = (number: number, source: string | null, ref = 'vibem/run-1') => ({
      number,
      title: 't',
      state: 'open',
      head: { ref, repo: source ? { full_name: source } : null },
      base: { ref: 'main', repo: { full_name: 'vibem/shop-code' } },
    });
    let open = [pr(9, 'mallory/shop-code'), pr(8, null), pr(6, 'vibem/shop-code', 'other'), pr(7, 'vibem/shop-code')];
    let refusal = 'pull request already exists for these targets [id: 1]';
    let missing: number | null = 0;
    const { calls, fetchFn } = scripted({
      ...base,
      [`GET ${R}/branches/main`]: () => [200, { commit: { id: 'base0' } }],
      [`GET ${R}/branches/vibem%2Frun-1`]: () => [200, { commit: { id: 'head1' } }],
      [`GET ${R}/compare/vibem%2Frun-1...main`]: () => [200, { total_commits: 0 }],
      [`GET ${R}/compare/main...vibem%2Frun-1`]: () =>
        missing === null ? [404, { message: 'not found' }] : [200, { total_commits: missing }],
      [`POST ${R}/pulls`]: () => [409, { message: refusal }],
      [`GET ${R}/pulls`]: () => [200, open],
      [`PATCH ${R}/pulls/7`]: () => [200, open.at(-1)],
      [`GET ${R}/pulls/7/commits`]: () => [200, [{ sha: 'head1' }]],
      [`POST ${R}/pulls/7/merge`]: () => [200, null],
    });
    const git = provider(fetchFn);
    expect(await git.mergeBranch(input)).toMatchObject({ status: 'fast_forward' });
    expect(await git.openPullRequest({ ...input, body: 'b' })).toMatchObject({ number: 7 });
    expect(calls.filter((c) => /\/pulls\/(6|8|9)/.test(c.path))).toEqual([]);
    // Only other repos' requests: nothing of ours to merge, and a refusal is not taken for "up to date".
    open = open.slice(0, 2);
    missing = 1;
    await expect(git.mergeBranch(input)).rejects.toThrow(/already exists/);
    missing = 0;
    await expect(git.openPullRequest({ ...input, body: 'b' })).rejects.toThrow(/refused the pull request/);
    // "No changes" is believed only when main has every commit of the branch (VM-2443).
    refusal = 'no changes between the branches';
    expect(await git.mergeBranch(input)).toEqual({ status: 'up_to_date' });
    missing = 1;
    await expect(git.mergeBranch(input)).rejects.toThrow(/no changes between/);
    missing = null;
    await expect(git.mergeBranch(input)).rejects.toThrow(/no changes between/);
  });

  it('a conflict still closes the pull request after mergeCheckMs', async () => {
    const { calls, fetchFn } = gitea({ behind: 1, ff: [[200, null]], merge: tryLater });
    const p = new GiteaProvider({
      url: 'http://gitea:3000/',
      owner: 'vibem',
      token: () => ADMIN_TOKEN,
      fetch: fetchFn,
      mergeCheckMs: 0,
    });
    expect(await p.mergeBranch(input)).toEqual({ status: 'conflict', files: ['a.txt'] });
    expect(dos(calls)).toEqual(['merge']);
    expect(calls.some((c) => c.method === 'PATCH' && c.path === `${R}/pulls/7`)).toBe(true);
  });
});

describe('GiteaProvider.readFile (task VM-24)', () => {
  it('reads one file of a branch through the contents API; a missing file or a directory is null', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /repos/vibem/shop-workspace/contents/.vibemachine/project.yaml': () => [
        200,
        { type: 'file', sha: 'abc123', content: Buffer.from('version: 1\nconfig: {}\n').toString('base64') },
      ],
      'GET /repos/vibem/shop-workspace/contents/docs': () => [200, [{ type: 'file', sha: 'x' }]],
    });
    const p = provider(fetchFn);
    expect(await p.readFile({ repo: 'shop-workspace', path: '.vibemachine/project.yaml', branch: 'dev' })).toEqual({
      content: 'version: 1\nconfig: {}\n',
      sha: 'abc123',
    });
    expect(calls.at(-1)?.path).toBe('/repos/vibem/shop-workspace/contents/.vibemachine/project.yaml?ref=dev');
    expect(await p.readFile({ repo: 'shop-workspace', path: 'missing.md' })).toBeNull();
    expect(await p.readFile({ repo: 'shop-workspace', path: 'docs' })).toBeNull();
  });
});

describe('issue authors (task VM-1226)', () => {
  it('Gitea: owner by name, collaborators, org members, merged pull requests counted from closed ones', async () => {
    const pr = (merged: boolean) => ({ number: 1, pull_request: { merged } });
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /repos/vibem/app/issues': (c) => [
        200,
        c.path.includes('created_by=ann') ? [pr(true), pr(false), pr(true)] : [],
      ],
      'GET /repos/vibem/app/collaborators/bob': () => [204],
      'GET /repos/vibem/app/collaborators/carl': () => [404],
      'GET /orgs/vibem/members/carl': () => [204],
    });
    const p = provider(fetchFn);
    expect(await p.issueAuthor('app', 'VIBEM')).toEqual({ trust: 'owner', merged_prs: 0 });
    expect(await p.issueAuthor('app', 'bob')).toEqual({ trust: 'collaborator', merged_prs: 0 });
    expect(await p.issueAuthor('app', 'carl')).toEqual({ trust: 'collaborator', merged_prs: 0 });
    expect(await p.issueAuthor('app', 'ann')).toEqual({ trust: 'contributor', merged_prs: 2 });
    expect(await p.issueAuthor('app', 'eve')).toEqual({ trust: null, merged_prs: 0 });
    expect(calls.find((c) => c.path.includes('created_by=ann'))!.path).toBe(
      '/repos/vibem/app/issues?type=pulls&state=closed&created_by=ann&limit=50&page=1',
    );
  });

  it('fake: set per login or per repo; its owner is the owner; lookups recorded', async () => {
    const git = new FakeGitProvider();
    git.setIssueAuthor('ann', { trust: 'contributor', merged_prs: 3 });
    git.setIssueAuthor('ann', { trust: 'collaborator', merged_prs: 3 }, 'shop');
    expect(await git.issueAuthor('blog', 'ann')).toEqual({ trust: 'contributor', merged_prs: 3 });
    expect(await git.issueAuthor('shop', 'ann')).toEqual({ trust: 'collaborator', merged_prs: 3 });
    expect(await git.issueAuthor('shop', 'vibem')).toEqual({ trust: 'owner', merged_prs: 0 });
    expect(await git.issueAuthor('shop', 'eve')).toEqual({ trust: null, merged_prs: 0 });
    expect(git.authorLookups).toEqual(['blog:ann', 'shop:ann', 'shop:vibem', 'shop:eve']);
  });
});

describe('GiteaProvider pull request list and one issue (task VM-1056)', () => {
  const pull = (number: number, state: string, merged = false) => ({
    number,
    html_url: `u${number}`,
    title: `T${number}`,
    state,
    merged,
    merge_commit_sha: merged ? 'm' : null,
    head: { ref: `h${number}` },
    base: { ref: 'main' },
  });

  it('lists one page newest first with the state and a capped limit; an issue, never a pull request', async () => {
    const { calls, fetchFn } = scripted({
      ...base,
      'GET /repos/vibem/app/pulls': () => [200, [pull(2, 'open'), pull(5, 'closed', true)]],
      'GET /repos/vibem/app/issues/4': () => [
        200,
        { number: 4, title: 'Bug', state: 'open', html_url: 'i4', updated_at: 'x', labels: [{ name: 'bug' }] },
      ],
      'GET /repos/vibem/app/issues/5': () => [200, { number: 5, title: 'PR', state: 'open', pull_request: {} }],
    });
    const p = provider(fetchFn);
    const out = await p.listPullRequests('app', { state: 'all', limit: 500 });
    expect(out.map((x) => [x.number, x.state])).toEqual([
      [5, 'merged'],
      [2, 'open'],
    ]);
    expect(calls.find((c) => c.path.startsWith('/repos/vibem/app/pulls'))!.path).toBe(
      '/repos/vibem/app/pulls?state=all&limit=50&page=1',
    );
    await p.listPullRequests('app');
    expect(calls.at(-1)!.path).toBe('/repos/vibem/app/pulls?state=open&limit=30&page=1');
    expect(await p.getIssue('app', 4)).toEqual({
      number: 4,
      title: 'Bug',
      body: '',
      state: 'open',
      labels: ['bug'],
      url: 'i4',
      author: '',
      updatedAt: 'x',
    });
    expect(await p.getIssue('app', 5)).toBeNull();
    expect(await p.getIssue('app', 6)).toBeNull();
  });
});
