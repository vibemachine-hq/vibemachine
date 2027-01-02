// GitHub provider (task VM-16) against a scripted REST API: no network, no real tokens.
import { readFileSync } from 'node:fs';
import type { PipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { stepContext } from '../../test/pipeline-step-context.js';
import { GitTarget } from '../pipelines/targets/git.js';
import type { FetchLike } from './fetch.js';
import { associationTrust, GitHubProvider } from './github.js';
import { blobSha } from './provider-http.js';
import { GitProviderError } from './provider.js';

const TOKEN = 'ghp_test0123456789abcdefghijklmnop';

interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (c: Call) => [number, unknown?];

/** Scripted GitHub: handlers keyed by `METHOD /path` (path without query); unknown → 404. */
function scripted(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = {
      method: init.method ?? 'GET',
      url,
      path: u.pathname + u.search,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const h = handlers[`${call.method} ${u.pathname}`];
    const [status, body] = h ? h(call) : [404, { message: 'Not Found' }];
    return new Response(body === undefined || status === 204 ? null : JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}

const repoJson = (owner: string, name: string, extra: Record<string, unknown> = {}) => ({
  name,
  full_name: `${owner}/${name}`,
  owner: { login: owner },
  clone_url: `https://github.com/${owner}/${name}.git`,
  ssh_url: `git@github.com:${owner}/${name}.git`,
  html_url: `https://github.com/${owner}/${name}`,
  default_branch: 'main',
  private: true,
  size: 0,
  ...extra,
});

/** A recorded-shape GitHub answer from `test/fixtures/github-ci/` (task VM-1356). */
const ciFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../test/fixtures/github-ci/${name}.json`, import.meta.url), 'utf8'));

const me: Record<string, Handler> = {
  'GET /user': () => [200, { login: 'octo' }],
  'GET /users/acme': () => [200, { login: 'acme', type: 'Organization' }],
};

function provider(fetchFn: FetchLike, opts: { owner?: string; url?: string; token?: string | null } = {}) {
  return new GitHubProvider({
    ...(opts.url ? { url: opts.url } : {}),
    ...(opts.owner ? { owner: opts.owner } : {}),
    token: () => (opts.token === null ? undefined : (opts.token ?? TOKEN)),
    fetch: fetchFn,
  });
}

describe('GitHubProvider (VM-16)', () => {
  it('talks to api.github.com with the token, an API version and a user agent; GHE uses <url>/api/v3', async () => {
    const s = scripted({ ...me, 'GET /meta': () => [200, {}] });
    const status = await provider(s.fetchFn).check();
    expect(status).toMatchObject({ kind: 'github', ok: true, url: 'https://github.com', owner: 'octo' });
    expect(status.degraded?.join(' ')).toMatch(/per-run tokens/);
    const first = s.calls[0]!;
    expect(first.url).toBe('https://api.github.com/user');
    expect(first.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.headers['x-github-api-version']).toBe('2022-11-28');
    expect(first.headers['user-agent']).toBe('VibeMachine');

    const ghe = scripted({ ...me, 'GET /api/v3/user': () => [200, { login: 'octo' }] });
    const g = provider(ghe.fetchFn, { url: 'https://ghe.example.com/' });
    expect(g.url).toBe('https://ghe.example.com');
    await g.getRepo('x').catch(() => undefined);
    expect(ghe.calls[0]!.url).toBe('https://ghe.example.com/api/v3/user');
  });

  it('check() reports a bad token without echoing it; no token → not_configured', async () => {
    const s = scripted({ 'GET /user': () => [401, { message: 'Bad credentials' }] });
    const status = await provider(s.fetchFn).check();
    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/GitHub refused GET \/user \(401\): Bad credentials/);
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    await expect(provider(s.fetchFn, { token: null }).getRepo('x')).rejects.toMatchObject({ code: 'not_configured' });
  });

  it('creates repos for the token user or an organisation; a taken name → exists; another user → refused', async () => {
    const s = scripted({
      ...me,
      'POST /user/repos': (c) => [201, repoJson('octo', (c.body as { name: string }).name)],
      'POST /orgs/acme/repos': (c) =>
        (c.body as { name: string }).name === 'taken'
          ? [
              422,
              { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] },
            ]
          : [201, repoJson('acme', (c.body as { name: string }).name)],
      'GET /users/someone': () => [200, { login: 'someone', type: 'User' }],
    });
    const mine = await provider(s.fetchFn).createRepo({ name: 'app-workspace' });
    expect(mine).toMatchObject({ owner: 'octo', fullName: 'octo/app-workspace', empty: true, private: true });
    expect(s.calls.find((c) => c.path === '/user/repos')?.body).toMatchObject({ private: true, auto_init: false });
    const org = await provider(s.fetchFn, { owner: 'acme' }).createRepo({ name: 'app-code' });
    expect(org.cloneUrl).toBe('https://github.com/acme/app-code.git');
    await expect(provider(s.fetchFn, { owner: 'acme' }).createRepo({ name: 'taken' })).rejects.toMatchObject({
      code: 'exists',
    });
    await expect(provider(s.fetchFn, { owner: 'someone' }).createRepo({ name: 'x' })).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  it('gets and deletes repos; missing ones are null/false; an unknown owner is not_found', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app': () => [200, repoJson('octo', 'app', { size: 12 })],
      'DELETE /repos/octo/app': () => [204],
    });
    const gh = provider(s.fetchFn);
    expect(await gh.getRepo('app')).toMatchObject({ name: 'app', empty: false, defaultBranch: 'main' });
    expect(await gh.getRepo('nope')).toBeNull();
    expect(await gh.deleteRepo('app')).toBe(true);
    expect(await gh.deleteRepo('nope')).toBe(false);
    await expect(provider(s.fetchFn, { owner: 'ghost' }).getRepo('a')).rejects.toBeInstanceOf(GitProviderError);
  });

  it('seeds an empty repo with exactly one root commit holding every file', async () => {
    let ref = '';
    const s = scripted({
      ...me,
      'GET /repos/octo/app': () => [200, repoJson('octo', 'app')],
      'GET /repos/octo/app/branches': () => [200, []],
      'PUT /repos/octo/app/contents/README.md': () => [201, { commit: { sha: 'first' } }],
      'POST /repos/octo/app/git/trees': () => [201, { sha: 'tree1' }],
      'POST /repos/octo/app/git/commits': () => [201, { sha: 'root1' }],
      'PATCH /repos/octo/app/git/refs/heads/main': (c) => {
        ref = (c.body as { sha: string }).sha;
        return [200, {}];
      },
    });
    await provider(s.fetchFn).seedFiles({
      repo: 'app',
      message: 'Initial commit',
      files: [
        { path: 'README.md', content: '# App\n' },
        { path: 'docs/a b.md', content: 'x' },
      ],
    });
    const tree = s.calls.find((c) => c.path.endsWith('/git/trees'))!.body as { base_tree?: string; tree: unknown[] };
    expect(tree.base_tree).toBeUndefined();
    expect(tree.tree).toHaveLength(2);
    const commit = s.calls.find((c) => c.path.endsWith('/git/commits'))!.body as { parents: string[] };
    expect(commit.parents).toEqual([]);
    expect(ref).toBe('root1');
    expect(s.calls.find((c) => c.path.endsWith('/refs/heads/main'))!.body).toMatchObject({ force: true });
  });

  it('branch push access: protected branches are protected with unknown push rights; missing ones null (VM-2184)', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app/branches/main': () => [200, { name: 'main', protected: true }],
      'GET /repos/octo/app/branches/dev': () => [200, { name: 'dev', protected: false }],
    });
    const p = provider(s.fetchFn);
    expect(await p.branchPushAccess('app', 'main')).toEqual({ protected: true, canPush: null });
    expect(await p.branchPushAccess('app', 'dev')).toEqual({ protected: false, canPush: true });
    expect(await p.branchPushAccess('app', 'gone')).toBeNull();
    expect(s.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('commitFiles skips unchanged files (blob sha) and commits the rest on top of the branch', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app': () => [200, repoJson('octo', 'app', { size: 3 })],
      'GET /repos/octo/app/branches': () => [200, [{ name: 'main' }]],
      'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: 'head1' } }],
      'GET /repos/octo/app/contents/same.txt': () => [200, { type: 'file', sha: blobSha('same\n') }],
      'GET /repos/octo/app/contents/changed.txt': () => [200, { type: 'file', sha: blobSha('old\n') }],
      'GET /repos/octo/app/git/commits/head1': () => [200, { tree: { sha: 'tree0' } }],
      'POST /repos/octo/app/git/trees': () => [201, { sha: 'tree2' }],
      'POST /repos/octo/app/git/commits': () => [201, { sha: 'c2' }],
      'PATCH /repos/octo/app/git/refs/heads/main': () => [200, {}],
    });
    const gh = provider(s.fetchFn);
    const res = await gh.commitFiles({
      repo: 'app',
      message: 'update',
      files: [
        { path: 'same.txt', content: 'same\n' },
        { path: 'changed.txt', content: 'new\n' },
        { path: 'added.txt', content: 'hi' },
      ],
    });
    expect(res).toEqual({ commit: 'c2', changed: ['changed.txt', 'added.txt'] });
    expect((s.calls.find((c) => c.path.endsWith('/git/trees'))!.body as { base_tree: string }).base_tree).toBe('tree0');
    expect((s.calls.find((c) => c.path.endsWith('/git/commits'))!.body as { parents: string[] }).parents).toEqual([
      'head1',
    ]);
    expect(s.calls.find((c) => c.method === 'PATCH')!.body).toMatchObject({ sha: 'c2', force: false });
    const none = await gh.commitFiles({
      repo: 'app',
      message: 'noop',
      files: [{ path: 'same.txt', content: 'same\n' }],
    });
    expect(none).toEqual({ commit: null, changed: [] });
  });

  describe('mergeBranch', () => {
    const merging = (cmp: Record<string, unknown>, extra: Record<string, Handler> = {}) =>
      scripted({
        ...me,
        'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: 'base1' } }],
        'GET /repos/octo/app/git/ref/heads/vibem/run-1': () => [200, { object: { sha: 'head1' } }],
        'GET /repos/octo/app/compare/main...vibem/run-1': () => [200, cmp],
        'PATCH /repos/octo/app/git/refs/heads/main': () => [200, {}],
        'GET /repos/octo/app': () => [200, repoJson('octo', 'app')],
        'DELETE /repos/octo/app/git/refs/heads/vibem/run-1': () => [204],
        'POST /repos/octo/app/merges': () => [201, { sha: 'merge1' }],
        ...extra,
      });
    const input = { repo: 'app', head: 'vibem/run-1', base: 'main', title: 'Merge run 1', deleteHead: true };

    it('fast-forwards when base is an ancestor of head (the ref moves without force)', async () => {
      const s = merging({ status: 'ahead', ahead_by: 2, files: [] });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'head1' });
      expect(s.calls.find((c) => c.method === 'PATCH')!.body).toEqual({ sha: 'head1', force: false });
      expect(s.calls.some((c) => c.path.endsWith('/merges'))).toBe(false);
      expect(s.calls.some((c) => c.method === 'DELETE')).toBe(true);
    });

    it('diverged → a merge commit with the title; base moved during a fast-forward → a merge commit too', async () => {
      const s = merging({ status: 'diverged', ahead_by: 1, files: [] });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'merged', sha: 'merge1' });
      expect(s.calls.find((c) => c.path.endsWith('/merges'))!.body).toEqual({
        base: 'main',
        head: 'vibem/run-1',
        commit_message: 'Merge run 1',
      });
      const moved = merging(
        { status: 'ahead', ahead_by: 1, files: [] },
        { 'PATCH /repos/octo/app/git/refs/heads/main': () => [422, { message: 'Update is not a fast forward' }] },
      );
      expect(await provider(moved.fetchFn).mergeBranch(input)).toEqual({ status: 'merged', sha: 'merge1' });
    });

    it('a conflict changes nothing and lists the files of head; head contained → up_to_date', async () => {
      const s = merging(
        { status: 'diverged', ahead_by: 1, files: [{ filename: 'src/a.ts' }, { filename: 'b.md' }] },
        { 'POST /repos/octo/app/merges': () => [409, { message: 'Merge conflict' }] },
      );
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'conflict', files: ['src/a.ts', 'b.md'] });
      expect(s.calls.some((c) => c.method === 'DELETE' || c.method === 'PATCH')).toBe(false);
      const behind = merging({ status: 'behind', ahead_by: 0 });
      expect(await provider(behind.fetchFn).mergeBranch(input)).toEqual({ status: 'up_to_date' });
    });

    it('a missing head is missing; a missing base is created at the head and the default branch (VM-3177)', async () => {
      let defaultBranch = 'vibem/run-1';
      const s = scripted({
        ...me,
        'GET /repos/octo/app': () => [200, { ...repoJson('octo', 'app'), default_branch: defaultBranch }],
        'PATCH /repos/octo/app': (c) => {
          defaultBranch = (c.body as { default_branch: string }).default_branch;
          return [200, {}];
        },
        'GET /repos/octo/app/git/ref/heads/vibem/run-1': () => [200, { object: { sha: 'head1' } }],
        'POST /repos/octo/app/git/refs': () => [201, {}],
        'DELETE /repos/octo/app/git/refs/heads/vibem/run-1': () => [204],
      });
      const gh = provider(s.fetchFn);
      expect(await gh.mergeBranch(input)).toEqual({ status: 'fast_forward', sha: 'head1' });
      expect(s.calls.find((c) => c.method === 'POST')!.body).toEqual({ ref: 'refs/heads/main', sha: 'head1' });
      expect(defaultBranch).toBe('main');
      expect(s.calls.at(-1)!.method).toBe('DELETE');
      expect(await gh.mergeBranch({ ...input, head: 'gone' })).toMatchObject({ status: 'missing' });
    });

    it('a deletion GitHub refuses is a warning of the merge; a branch already gone is none (VM-3177)', async () => {
      const refusing = (message: string) =>
        merging(
          { status: 'ahead', ahead_by: 2, files: [] },
          { 'DELETE /repos/octo/app/git/refs/heads/vibem/run-1': () => [422, { message }] },
        );
      expect(await provider(refusing('Cannot delete this branch').fetchFn).mergeBranch(input)).toEqual({
        status: 'fast_forward',
        sha: 'head1',
        cleanup: expect.stringContaining('Cannot delete this branch'),
      });
      expect(await provider(refusing('Reference does not exist').fetchFn).mergeBranch(input)).toEqual({
        status: 'fast_forward',
        sha: 'head1',
      });
    });
  });

  it('deleteMergedBranch keeps a branch with commits of its own', async () => {
    let ahead = 1;
    const s = scripted({
      ...me,
      'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: 'b' } }],
      'GET /repos/octo/app/git/ref/heads/old': () => [200, { object: { sha: 'o' } }],
      'GET /repos/octo/app/compare/main...old': () => [200, { status: 'diverged', ahead_by: ahead }],
      'GET /repos/octo/app': () => [200, repoJson('octo', 'app')],
      'DELETE /repos/octo/app/git/refs/heads/old': () => [204],
    });
    const gh = provider(s.fetchFn);
    expect(await gh.deleteMergedBranch({ repo: 'app', branch: 'old', base: 'main' })).toBe('not_merged');
    ahead = 0;
    expect(await gh.deleteMergedBranch({ repo: 'app', branch: 'old', base: 'main' })).toBe('deleted');
    expect(await gh.deleteMergedBranch({ repo: 'app', branch: 'nope', base: 'main' })).toBe('missing');
  });

  it('protects branches with one ruleset (no deletion, no force push), updated in place', async () => {
    let sets: { id: number; name: string }[] = [];
    let stored: { conditions: { ref_name: { include: string[] } } } | undefined;
    const s = scripted({
      ...me,
      'GET /repos/octo/app/rulesets': () => [200, sets],
      'POST /repos/octo/app/rulesets': (c) => {
        stored = c.body as typeof stored;
        sets = [{ id: 7, name: 'VibeMachine protected branches' }];
        return [201, { id: 7 }];
      },
      'GET /repos/octo/app/rulesets/7': () => [200, stored],
      'PUT /repos/octo/app/rulesets/7': (c) => {
        stored = c.body as typeof stored;
        return [200, {}];
      },
    });
    const gh = provider(s.fetchFn);
    await gh.protectBranches({ repo: 'app', branches: ['main', 'main'] });
    expect(stored).toMatchObject({
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/main'] } },
      rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }],
    });
    await gh.protectBranches({ repo: 'app', branches: ['dev'] });
    expect(stored!.conditions.ref_name.include).toEqual(['refs/heads/main', 'refs/heads/dev']);
    expect(s.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('pull requests: opens one, reuses the open one for the same branches, maps merged/closed', async () => {
    const pull = (n: number, extra: Record<string, unknown> = {}) => ({
      number: n,
      html_url: `https://github.com/octo/app/pull/${n}`,
      title: 'T',
      state: 'open',
      head: { ref: 'vibem/run-1', repo: { full_name: 'octo/app' } },
      base: { ref: 'main', repo: { full_name: 'octo/app' } },
      ...extra,
    });
    let exists = false;
    const s = scripted({
      ...me,
      'POST /repos/octo/app/pulls': () =>
        exists
          ? [422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] }]
          : [201, pull(5)],
      'GET /repos/octo/app/pulls': (c) => {
        expect(c.path).toContain(`head=${encodeURIComponent('octo:vibem/run-1')}`);
        // The owner's second repo of the network with the same branch (VM-2413).
        return [200, [pull(8, { head: { ref: 'vibem/run-1', repo: { full_name: 'octo/app-fork' } } }), pull(5)]];
      },
      'PATCH /repos/octo/app/pulls/5': (c) => [200, pull(5, { title: (c.body as { title: string }).title })],
      'GET /repos/octo/app/pulls/5': () => [
        200,
        pull(5, { state: 'closed', merged_at: '2026-12-05T10:00:00Z', merge_commit_sha: 'm1' }),
      ],
      'GET /repos/octo/app/pulls/6': () => [200, pull(6, { state: 'closed', merged_at: null })],
    });
    const gh = provider(s.fetchFn);
    const input = { repo: 'app', head: 'vibem/run-1', base: 'main', title: 'T', body: 'summary' };
    expect(await gh.openPullRequest(input)).toMatchObject({ number: 5, state: 'open', head: 'vibem/run-1' });
    exists = true;
    expect(await gh.openPullRequest({ ...input, title: 'T2' })).toMatchObject({ number: 5, title: 'T2' });
    expect(await gh.getPullRequest('app', 5)).toMatchObject({ state: 'merged', mergeSha: 'm1' });
    expect(await gh.getPullRequest('app', 6)).toMatchObject({ state: 'closed', mergeSha: null });
    expect(await gh.getPullRequest('app', 99)).toBeNull();
  });

  it('comments: conversation comments, and reviews with their inline comments folded in (one id sequence each)', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app/issues/5/comments': () => [
        200,
        [{ id: 900, user: { login: 'ann' }, body: 'looks good', created_at: '2026-12-05T10:00:00Z' }],
      ],
      'GET /repos/octo/app/pulls/5/comments': () => [
        200,
        [
          { id: 50, pull_request_review_id: 11, path: 'src/a.ts', body: 'rename this', user: { login: 'bob' } },
          { id: 51, pull_request_review_id: 11, path: 'src/b.ts', body: 'and this', user: { login: 'bob' } },
          { id: 52, pull_request_review_id: 12, path: 'README.md', body: 'typo', user: { login: 'bob' } },
        ],
      ],
      'GET /repos/octo/app/pulls/5/reviews': () => [
        200,
        [
          {
            id: 11,
            user: { login: 'bob' },
            body: 'Please fix',
            state: 'CHANGES_REQUESTED',
            submitted_at: '2026-12-05T11:00:00Z',
          },
          { id: 12, user: { login: 'bob' }, body: '', state: 'COMMENTED', submitted_at: '2026-12-05T12:00:00Z' },
          { id: 13, user: { login: 'bob' }, body: '', state: 'APPROVED', submitted_at: '2026-12-05T13:00:00Z' },
          { id: 14, user: { login: 'bob' }, body: 'draft', state: 'PENDING' },
        ],
      ],
    });
    const out = await provider(s.fetchFn).listComments('app', 5, { pullRequest: true });
    expect(out.map((c) => [c.kind, c.id, c.state, c.path])).toEqual([
      ['comment', 900, null, null],
      ['review', 11, 'REQUEST_CHANGES', null],
      ['review', 12, 'COMMENT', 'README.md'],
    ]);
    expect(out[1]!.body).toBe('Please fix\n- `src/a.ts`: rename this\n- `src/b.ts`: and this');
    expect(out[2]!.body).toBe('typo');
    // An issue reads conversation comments only.
    expect(await provider(s.fetchFn).listComments('app', 5)).toHaveLength(1);
  });

  it('issues: pull requests left out, labels by name; comment and close', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app/issues': () => [
        200,
        [
          {
            number: 3,
            title: 'Bug',
            body: null,
            state: 'open',
            labels: [{ name: 'bug' }, 'p1'],
            html_url: 'u3',
            user: { login: 'ann' },
            updated_at: 'x',
          },
          { number: 4, title: 'PR', state: 'open', html_url: 'u4', updated_at: 'y', pull_request: {} },
        ],
      ],
      'POST /repos/octo/app/issues/3/comments': () => [201, {}],
      'PATCH /repos/octo/app/issues/3': () => [200, {}],
    });
    const gh = provider(s.fetchFn);
    expect(await gh.listIssues('app', { since: '2026-12-01T00:00:00Z' })).toEqual([
      {
        number: 3,
        title: 'Bug',
        body: '',
        state: 'open',
        labels: ['bug', 'p1'],
        url: 'u3',
        author: 'ann',
        updatedAt: 'x',
      },
    ]);
    expect(s.calls[1]!.path).toContain('state=all');
    expect(s.calls[1]!.path).toContain('since=2026-12-01T00%3A00%3A00Z');
    await gh.commentIssue('app', 3, 'done', { close: true });
    expect(s.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { state: 'closed' } });
  });

  it('issue authors: author_association on the issue; owner, collaborators and merged PRs by lookup (VM-1226)', async () => {
    const issue = (n: number, association?: string) => ({
      number: n,
      title: 'T',
      state: 'open',
      html_url: `u${n}`,
      updated_at: 'x',
      ...(association ? { author_association: association } : {}),
    });
    const s = scripted({
      ...me,
      'GET /repos/octo/app/issues': () => [
        200,
        [
          issue(1, 'OWNER'),
          issue(2, 'MEMBER'),
          issue(3, 'COLLABORATOR'),
          issue(4, 'CONTRIBUTOR'),
          issue(5, 'NONE'),
          issue(6),
        ],
      ],
      'GET /search/issues': (c) => [200, { total_count: c.path.includes('author%3Aann') ? 4 : 0 }],
      'GET /repos/octo/app/collaborators/bob': () => [204],
    });
    const gh = provider(s.fetchFn);
    const trust = (await gh.listIssues('app')).map((i) => i.authorTrust);
    expect(trust).toEqual(['owner', 'collaborator', 'collaborator', 'contributor', null, undefined]);
    expect(associationTrust('first_time_contributor')).toBeNull();
    expect(await gh.issueAuthor('app', 'Octo')).toEqual({ trust: 'owner', merged_prs: 0 });
    expect(await gh.issueAuthor('app', 'bob')).toEqual({ trust: 'collaborator', merged_prs: 0 });
    expect(await gh.issueAuthor('app', 'ann')).toEqual({ trust: 'contributor', merged_prs: 4 });
    expect(await gh.issueAuthor('app', 'eve')).toEqual({ trust: null, merged_prs: 0 });
    const search = s.calls.find((c) => c.path.startsWith('/search/issues'))!;
    expect(decodeURIComponent(search.path)).toContain('q=repo:octo/app type:pr is:merged author:Octo');
    // Search refused (rate limit): unknown count, never a failed sync.
    const limited = scripted({ ...me, 'GET /search/issues': () => [403, { message: 'rate limit' }] });
    expect(await provider(limited.fetchFn).issueAuthor('app', 'eve')).toEqual({ trust: null, merged_prs: null });
    // The collaborator lookup: a missing right is "unknown", the rate limit says nothing about the login (VM-2313).
    const collab = (message: string) =>
      provider(
        scripted({
          ...me,
          'GET /search/issues': () => [200, { total_count: 0 }],
          'GET /repos/octo/app/collaborators/eve': () => [403, { message }],
        }).fetchFn,
      ).issueAuthor('app', 'eve');
    expect(await collab('Must have push access')).toEqual({ trust: null, merged_prs: 0 });
    await expect(collab('API rate limit exceeded')).rejects.toThrow(/rate limit/);
  });

  it('pull request list: one page newest first by state, capped; one issue, never a pull request (VM-1056)', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/app/pulls': () => [
        200,
        [
          { number: 9, html_url: 'p9', title: 'New', state: 'open', head: { ref: 'a' }, base: { ref: 'main' } },
          { number: 8, html_url: 'p8', title: 'Done', state: 'closed', merged_at: 't', merge_commit_sha: 'm8' },
        ],
      ],
      'GET /repos/octo/app/issues/3': () => [200, { number: 3, title: 'Bug', state: 'open', html_url: 'u3' }],
      'GET /repos/octo/app/issues/4': () => [200, { number: 4, title: 'PR', state: 'open', pull_request: {} }],
    });
    const gh = provider(s.fetchFn);
    const out = await gh.listPullRequests('app', { state: 'all', limit: 99 });
    expect(out.map((p) => [p.number, p.state, p.mergeSha])).toEqual([
      [9, 'open', null],
      [8, 'merged', 'm8'],
    ]);
    expect(s.calls.at(-1)!.path).toContain('state=all&sort=created&direction=desc&per_page=50&page=1');
    expect(await gh.getIssue('app', 3)).toMatchObject({ number: 3, title: 'Bug', labels: [], body: '' });
    expect(await gh.getIssue('app', 4)).toBeNull();
    expect(await gh.getIssue('app', 5)).toBeNull();
  });

  it('issue pages: pull requests among them do not count towards max; a pull request has text and head (VM-2839)', async () => {
    const items = Array.from({ length: 250 }, (_, i) => ({
      number: 250 - i,
      title: 'T',
      state: 'open',
      html_url: 'u',
      ...(i < 90 ? { pull_request: {} } : {}),
    }));
    const s = scripted({
      ...me,
      'GET /repos/octo/app/issues': (c) => {
        const page = Number(/[?&]page=(\d+)/.exec(c.path)![1]);
        return [200, items.slice((page - 1) * 100, page * 100)];
      },
      'GET /repos/octo/app/pulls/9': () => [
        200,
        {
          number: 9,
          html_url: 'p',
          title: 'N',
          state: 'open',
          body: 'Why',
          user: { login: 'dev' },
          head: { ref: 'a', sha: 'abc' },
        },
      ],
      'POST /repos/octo/app/issues/9/comments': () => [201, {}],
    });
    const gh = provider(s.fetchFn);
    const found = await gh.listIssues('app', { state: 'open', max: 20 });
    expect(found[0]!.number).toBe(160);
    expect(found.length).toBeGreaterThanOrEqual(20);
    expect(s.calls.filter((c) => c.path.includes('/issues?state=open'))).toHaveLength(2);
    expect(await gh.getPullRequest('app', 9)).toMatchObject({ body: 'Why', author: 'dev', headSha: 'abc' });
    await gh.commentPullRequest('app', 9, 'Hi');
    expect(s.calls.at(-1)).toMatchObject({ method: 'POST', body: { body: 'Hi' } });
  });

  it('gives the token user as git credential and mints no per-run tokens', async () => {
    const s = scripted(me);
    const gh = provider(s.fetchFn);
    expect(gh.capabilities.scopedTokens).toBe(false);
    expect(await gh.gitCredential()).toEqual({ username: 'octo', password: TOKEN });
    await expect(gh.issueScopedToken()).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(gh.revokeScopedTokens()).resolves.toBeUndefined();
    expect(await provider(s.fetchFn, { token: null }).gitCredential()).toBeNull();
  });

  it('rejects non-http URLs and URLs with credentials', () => {
    expect(() => provider(scripted({}).fetchFn, { url: 'ssh://github.com' })).toThrow(/http/);
    expect(() => provider(scripted({}).fetchFn, { url: 'https://u:p@github.com' })).toThrow(/credentials/);
  });

  it('ensureWebhook creates a signed JSON web hook, updates the one with the same URL, reports refusals (VM-781)', async () => {
    const hooks: { id: number; config: { url: string } }[] = [];
    const s = scripted({
      ...me,
      'GET /repos/octo/app/hooks': () => [200, hooks],
      'POST /repos/octo/app/hooks': () => [201, { id: 9 }],
      'PATCH /repos/octo/app/hooks/9': () => [200, { id: 9 }],
    });
    const gh = provider(s.fetchFn);
    const input = {
      repo: 'app',
      url: 'https://vm.example.com/api/v1/webhooks/github/shop',
      secret: 'x1',
      events: ['issues'],
    };
    expect(await gh.ensureWebhook(input)).toEqual({ status: 'created', events: ['issues'] });
    expect(s.calls.at(-1)).toMatchObject({
      method: 'POST',
      body: {
        name: 'web',
        active: true,
        events: ['issues'],
        config: { url: input.url, content_type: 'json', secret: 'x1', insecure_ssl: '0' },
      },
    });
    hooks.push({ id: 9, config: { url: input.url } });
    expect(await gh.ensureWebhook({ ...input, events: ['issues', 'status'] })).toEqual({
      status: 'updated',
      events: ['issues', 'status'],
    });
    expect(s.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { events: ['issues', 'status'] } });
    expect((s.calls.at(-1)!.body as Record<string, unknown>).name).toBeUndefined();

    const refused = scripted({
      ...me,
      'GET /repos/octo/app/hooks': () => [200, []],
      'POST /repos/octo/app/hooks': () => [422, { message: 'Validation Failed' }],
    });
    await expect(provider(refused.fetchFn).ensureWebhook(input)).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringMatching(/GitHub refused the webhook.*Validation Failed/),
    });
  });

  it('branchChecks: check runs and commit statuses of the branch head, mapped to failure/success/pending (VM-1356)', async () => {
    const sha = '4f1c2a9e0b7d4c3a8e6f5d2b1a0c9e8d7f6a5b4c';
    const s = scripted({
      ...me,
      'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha } }],
      [`GET /repos/octo/app/commits/${sha}/check-runs`]: () => [200, ciFixture('check-runs-failed')],
      [`GET /repos/octo/app/commits/${sha}/status`]: () => [200, ciFixture('status-failed')],
    });
    const gh = provider(s.fetchFn);
    const head = await gh.branchChecks('app', 'main');
    expect(head?.sha).toBe(sha);
    expect(head?.checks).toEqual([
      {
        name: 'gate',
        state: 'failure',
        url: 'https://github.com/octo/app/actions/runs/12000000001/job/31000000001',
        description: 'Process completed with exit code 1.',
      },
      {
        name: 'images (arm64)',
        state: 'success',
        url: 'https://github.com/octo/app/actions/runs/12000000002/job/31000000002',
        description: '',
      },
      { name: 'e2e', state: 'pending', url: expect.stringContaining('/job/31000000003'), description: '' },
      { name: 'docs', state: 'success', url: expect.stringContaining('/job/31000000004'), description: '' },
      { name: 'ci/external', state: 'failure', url: 'https://ci.example.com/builds/77', description: 'Build errored' },
      {
        name: 'license/cla',
        state: 'success',
        url: null,
        description: 'Contributor License Agreement is signed.',
      },
    ]);
    expect(s.calls.find((c) => c.path.includes('/check-runs'))?.path).toContain('filter=latest');
    // A missing branch has no checks; a token that may read neither is an error naming the permissions.
    expect(await gh.branchChecks('app', 'gone')).toBeNull();
    const refused = scripted({
      ...me,
      'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha } }],
      [`GET /repos/octo/app/commits/${sha}/check-runs`]: () => [403, { message: 'Resource not accessible' }],
      [`GET /repos/octo/app/commits/${sha}/status`]: () => [403, { message: 'Resource not accessible' }],
    });
    await expect(provider(refused.fetchFn).branchChecks('app', 'main')).rejects.toMatchObject({
      code: 'unauthorized',
      message: expect.stringContaining('Checks and Commit statuses read'),
    });
    // Statuses alone still count when check runs are refused.
    const statusOnly = scripted({
      ...me,
      'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha } }],
      [`GET /repos/octo/app/commits/${sha}/check-runs`]: () => [403, { message: 'Resource not accessible' }],
      [`GET /repos/octo/app/commits/${sha}/status`]: () => [200, ciFixture('status-failed')],
    });
    expect((await provider(statusOnly.fetchFn).branchChecks('app', 'main'))?.checks.map((c) => c.name)).toEqual([
      'ci/external',
      'license/cla',
    ]);
  });

  it('commitChecks with history: every run of each check with its completion time (VM-1563)', async () => {
    const sha = '4f1c2a9e0b7d4c3a8e6f5d2b1a0c9e8d7f6a5b4c';
    const run = (id: number, status: string, conclusion: string | null, completed_at: string | null) => ({
      id,
      name: 'Nightly gate',
      status,
      conclusion,
      completed_at,
      html_url: `https://github.com/octo/app/actions/runs/${id}/job/${id}`,
    });
    const s = scripted({
      ...me,
      [`GET /repos/octo/app/commits/${sha}`]: () => [200, { sha }],
      [`GET /repos/octo/app/commits/${sha}/check-runs`]: () => [
        200,
        { check_runs: [run(2, 'in_progress', null, null), run(1, 'completed', 'success', '2026-12-11T08:50:39Z')] },
      ],
      [`GET /repos/octo/app/commits/${sha}/status`]: () => [200, { statuses: [] }],
    });
    const gh = provider(s.fetchFn);
    const all = await gh.commitChecks('app', sha, { history: true });
    expect(all?.checks).toEqual([
      { name: 'Nightly gate', state: 'pending', url: expect.stringContaining('/runs/2/'), description: '' },
      {
        name: 'Nightly gate',
        state: 'success',
        url: expect.stringContaining('/runs/1/'),
        description: '',
        completed_at: '2026-12-11T08:50:39Z',
      },
    ]);
    expect(s.calls.find((c) => c.path.includes('/check-runs'))?.path).toContain('filter=all');
    // Without it: GitHub's newest run per name, no completion time.
    const latest = await gh.commitChecks('app', sha);
    expect(latest?.checks.every((c) => c.completed_at === undefined)).toBe(true);
    expect(s.calls.filter((c) => c.path.includes('/check-runs')).at(-1)?.path).toContain('filter=latest');
  });
  it('lists completed workflow runs since a time, failed ones with their failed jobs (VM-1421)', async () => {
    const s = scripted({
      ...me,
      'GET /repos/octo/shop/actions/runs': () => [
        200,
        {
          workflow_runs: [
            {
              id: 9,
              event: 'pull_request',
              head_repository: { full_name: 'other/shop' },
              name: 'Nightly',
              path: '.github/workflows/nightly.yml',
              head_branch: 'develop',
              head_sha: 'b'.repeat(40),
              conclusion: 'failure',
              html_url: 'https://github.com/octo/shop/actions/runs/9',
              updated_at: '2026-12-09T03:00:00Z',
            },
            {
              id: 8,
              name: 'Nightly',
              head_branch: 'develop',
              head_sha: 'c'.repeat(40),
              conclusion: 'success',
              html_url: 'https://github.com/octo/shop/actions/runs/8',
              updated_at: '2026-12-08T03:00:00Z',
            },
          ],
        },
      ],
      'GET /repos/octo/shop/actions/runs/9/jobs': () => [
        200,
        {
          jobs: [
            { name: 'gate', conclusion: 'failure' },
            { name: 'lint', conclusion: 'success' },
            { name: 'e2e', conclusion: 'timed_out' },
          ],
        },
      ],
    });
    const runs = await provider(s.fetchFn).workflowRuns('shop', { branch: 'develop', since: '2026-12-09T02:00:00Z' });
    expect(runs).toEqual([
      {
        id: '9',
        event: 'pull_request',
        head_repo: 'other/shop',
        fork: true,
        name: 'Nightly',
        file: 'nightly.yml',
        branch: 'develop',
        sha: 'b'.repeat(40),
        conclusion: 'failure',
        url: 'https://github.com/octo/shop/actions/runs/9',
        completed_at: '2026-12-09T03:00:00Z',
        failed_jobs: ['gate', 'e2e'],
      },
    ]);
    const list = s.calls.find((c) => c.path.startsWith('/repos/octo/shop/actions/runs?'))!;
    const q = new URL(list.url).searchParams;
    expect(Object.fromEntries(q)).toEqual({
      status: 'completed',
      per_page: '100',
      branch: 'develop',
      created: '>=2026-12-02T02:00:00.000Z',
    });
    // Without Actions read access: a clear error.
    const denied = scripted({ ...me, 'GET /repos/octo/shop/actions/runs': () => [403, { message: 'Forbidden' }] });
    await expect(provider(denied.fetchFn).workflowRuns('shop')).rejects.toThrow('needs Actions read access');
  });

  describe('CI runs: list, read, start (VM-1470)', () => {
    const run = (id: number, extra: Record<string, unknown> = {}) => ({
      id,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      display_title: 'Nightly',
      head_branch: 'develop',
      head_sha: 'c'.repeat(40),
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'failure',
      html_url: `https://github.com/octo/shop/actions/runs/${id}`,
      created_at: '2026-12-10T05:40:20Z',
      run_started_at: '2026-12-10T05:40:30Z',
      updated_at: '2026-12-10T06:23:33Z',
      run_attempt: 1,
      ...extra,
    });

    it('ciRuns lists runs in any state of one workflow and branch; a running one has no conclusion or duration', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/shop/actions/workflows/nightly.yml/runs': () => [
          200,
          { workflow_runs: [run(12, { status: 'in_progress', conclusion: null }), run(11)] },
        ],
      });
      const runs = await provider(s.fetchFn).ciRuns('shop', {
        workflow: '.github/workflows/nightly.yml',
        branch: 'develop',
        limit: 5,
      });
      expect(runs.map((r) => [r.id, r.status, r.conclusion, r.duration_s])).toEqual([
        ['12', 'in_progress', null, null],
        ['11', 'completed', 'failure', 2583],
      ]);
      expect(runs[1]).toMatchObject({
        workflow: 'Nightly',
        path: '.github/workflows/nightly.yml',
        branch: 'develop',
        event: 'workflow_dispatch',
        url: 'https://github.com/octo/shop/actions/runs/11',
        attempt: 1,
        failed_jobs: [],
      });
      const q = new URL(s.calls.at(-1)!.url).searchParams;
      expect(Object.fromEntries(q)).toEqual({ per_page: '5', branch: 'develop' });
      await provider(s.fetchFn).ciRuns('shop', { workflow: 'nightly.yml', page: 2 });
      expect(new URL(s.calls.at(-1)!.url).searchParams.get('page')).toBe('2');
      // Without a workflow: every run of the repo. Where the code came from and who started it (VM-1538).
      const own = { full_name: 'octo/shop' };
      const all = scripted({
        ...me,
        'GET /repos/octo/shop/actions/runs': () => [
          200,
          {
            workflow_runs: [
              run(1),
              run(2, { repository: own, head_repository: own, actor: { login: 'octo' } }),
              run(3, {
                event: 'pull_request',
                repository: own,
                head_repository: { full_name: 'mallory/shop' },
                actor: { login: 'mallory' },
                triggering_actor: { login: 'octo' },
              }),
            ],
          },
        ],
      });
      const origins = (await provider(all.fetchFn).ciRuns('shop')).map((r) => [r.id, r.head_repo, r.fork, r.actor]);
      expect(origins).toEqual([
        ['1', undefined, undefined, undefined],
        ['2', 'octo/shop', false, 'octo'],
        ['3', 'mallory/shop', true, 'octo'],
      ]);
    });

    it('ciRun reads one run with its failed jobs; unknown → null', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/shop/actions/runs/11': () => [200, run(11)],
        'GET /repos/octo/shop/actions/runs/11/jobs': () => [
          200,
          {
            jobs: [
              { name: 'Nightly gate', conclusion: 'failure' },
              { name: 'decide', conclusion: 'success' },
            ],
          },
        ],
      });
      const r = await provider(s.fetchFn).ciRun('shop', '11');
      expect(r).toMatchObject({ id: '11', conclusion: 'failure', failed_jobs: ['Nightly gate'] });
      expect(await provider(s.fetchFn).ciRun('shop', '99')).toBeNull();
    });

    it('dispatchWorkflow starts the workflow on the ref and answers the run GitHub names', async () => {
      const s = scripted({
        ...me,
        'POST /repos/octo/shop/actions/workflows/nightly.yml/dispatches': () => [
          200,
          { workflow_run_id: 13, run_url: 'https://api.github.com/repos/octo/shop/actions/runs/13' },
        ],
        'GET /repos/octo/shop/actions/runs/13': () => [200, run(13, { status: 'queued', conclusion: null })],
      });
      const r = await provider(s.fetchFn).dispatchWorkflow('shop', {
        workflow: 'nightly.yml',
        ref: 'develop',
        inputs: { force: 'true' },
      });
      expect(r).toMatchObject({
        workflow: 'nightly.yml',
        ref: 'develop',
        run: { id: '13', status: 'queued', conclusion: null },
        runs_url: 'https://github.com/octo/shop/actions/workflows/nightly.yml',
      });
      expect(s.calls.find((c) => c.method === 'POST')!.body).toEqual({
        ref: 'develop',
        inputs: { force: 'true' },
        return_run_details: true,
      });
    });

    it('dispatchWorkflow on a server without run details: retried plain, the run looked up once', async () => {
      const posts: unknown[] = [];
      const s = scripted({
        ...me,
        'POST /repos/octo/shop/actions/workflows/nightly.yml/dispatches': (c) => {
          posts.push(c.body);
          return posts.length === 1
            ? [422, { message: 'Invalid request. "return_run_details" is not a permitted key.' }]
            : [204];
        },
        'GET /repos/octo/shop/actions/workflows/nightly.yml/runs': () => [
          200,
          {
            workflow_runs: [
              run(21, { status: 'queued', conclusion: null, created_at: new Date().toISOString() }),
              run(20, { event: 'schedule' }),
            ],
          },
        ],
      });
      const r = await provider(s.fetchFn).dispatchWorkflow('shop', { workflow: 'nightly.yml', ref: 'develop' });
      expect(posts).toEqual([
        { ref: 'develop', inputs: {}, return_run_details: true },
        { ref: 'develop', inputs: {} },
      ]);
      expect(r.run?.id).toBe('21');
    });

    it('a failed dispatch says whether the workflow may run anyway (VM-3164)', async () => {
      const broken = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
      const cut = (status: number) =>
        new Response(new ReadableStream({ start: (c) => c.error(broken('UND_ERR_SOCKET')) }), { status });
      const json = (status: number) => new Response('{"message":"no"}', { status });
      const cases: [string, () => Response, 'unknown' | undefined][] = [
        [
          'timeout',
          () => {
            throw Object.assign(new Error('x'), { name: 'TimeoutError' });
          },
          'unknown',
        ],
        [
          'reset',
          () => {
            throw broken('ECONNRESET');
          },
          'unknown',
        ],
        ['502', () => json(502), 'unknown'],
        ['answer cut off', () => cut(200), 'unknown'],
        ['refusal cut off', () => cut(422), undefined],
        [
          'not connected',
          () => {
            throw broken('ECONNREFUSED');
          },
          undefined,
        ],
        ['422', () => json(422), undefined],
        ['403', () => json(403), undefined],
      ];
      const s = scripted({ ...me });
      for (const [name, answer, outcome] of cases) {
        const fetchFn: typeof s.fetchFn = async (url, init) =>
          init.method === 'POST' ? answer() : s.fetchFn(url, init);
        const err = await provider(fetchFn)
          .dispatchWorkflow('shop', { workflow: 'ci.yml', ref: 'develop' })
          .catch((e: unknown) => e);
        expect(err, name).toBeInstanceOf(GitProviderError);
        expect((err as GitProviderError).outcome, name).toBe(outcome);
      }
      // A read changes nothing.
      const down = provider(async (url, init) => (url.includes('/runs') ? json(502) : s.fetchFn(url, init)));
      await expect(down.ciRuns('shop')).rejects.toMatchObject({ code: 'unavailable', outcome: undefined });
    });

    it('ciJobs lists the latest attempt with the first failed step (VM-1382)', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/shop/actions/runs/11/jobs': () => [
          200,
          {
            jobs: [
              {
                id: 148929451151,
                name: 'Nightly gate',
                status: 'completed',
                conclusion: 'failure',
                html_url: 'https://github.com/octo/shop/actions/runs/11/job/148929451151',
                started_at: '2026-12-10T05:40:42Z',
                completed_at: '2026-12-10T06:23:33Z',
                steps: [
                  { name: 'Checkout', conclusion: 'success' },
                  { name: 'Gate (e2e all, perf off)', conclusion: 'failure' },
                  { name: 'e2e screenshots and reports', conclusion: 'success' },
                ],
              },
              { id: 5, name: 'decide', status: 'in_progress', conclusion: null },
            ],
          },
        ],
      });
      const jobs = await provider(s.fetchFn).ciJobs('shop', '11');
      expect(jobs).toEqual([
        {
          id: '148929451151',
          name: 'Nightly gate',
          status: 'completed',
          conclusion: 'failure',
          url: 'https://github.com/octo/shop/actions/runs/11/job/148929451151',
          started_at: '2026-12-10T05:40:42Z',
          completed_at: '2026-12-10T06:23:33Z',
          failed_step: 'Gate (e2e all, perf off)',
        },
        {
          id: '5',
          name: 'decide',
          status: 'in_progress',
          conclusion: null,
          url: '',
          started_at: null,
          completed_at: null,
          failed_step: null,
        },
      ]);
      expect(s.calls.at(-1)!.path).toBe('/repos/octo/shop/actions/runs/11/jobs?filter=latest&per_page=100');
    });

    it('rulesets reads each ruleset with its rules; --branch keeps those GitHub applies to it; 403 → the permission (VM-1769)', async () => {
      const detail = (id: number, name: string) => ({
        id,
        name,
        target: 'branch',
        enforcement: 'active',
        source_type: id === 2 ? 'Organization' : 'Repository',
        source: id === 2 ? 'octo' : 'octo/shop',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
        bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
      });
      const s = scripted({
        ...me,
        'GET /repos/octo/shop/rulesets': () => [200, [{ id: 1 }, { id: 2 }]],
        'GET /repos/octo/shop/rulesets/1': () => [200, detail(1, 'main')],
        'GET /repos/octo/shop/rulesets/2': () => [200, detail(2, 'org')],
        'GET /repos/octo/shop/rules/branches/develop': () => [200, [{ type: 'deletion', ruleset_id: 2 }]],
      });
      const all = await provider(s.fetchFn).rulesets('shop');
      expect(all[0]).toEqual({
        id: '1',
        name: 'main',
        target: 'branch',
        enforcement: 'active',
        source: 'Repository octo/shop',
        include: ['~DEFAULT_BRANCH'],
        exclude: [],
        rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
        bypass: ['RepositoryRole 5 (always)'],
      });
      expect(all.map((r) => r.id)).toEqual(['1', '2']);
      expect(s.calls.find((c) => c.path.startsWith('/repos/octo/shop/rulesets?'))!.path).toBe(
        '/repos/octo/shop/rulesets?includes_parents=true&per_page=100',
      );
      const dev = await provider(s.fetchFn).rulesets('shop', { branch: 'develop' });
      expect(dev.map((r) => r.name)).toEqual(['org']);
      const denied = scripted({ ...me, 'GET /repos/octo/shop/rulesets': () => [403, { message: 'no' }] });
      await expect(provider(denied.fetchFn).rulesets('shop')).rejects.toThrow(/Administration: Read/);
    });

    it('ciJobLog follows the redirect to the log without the token; none → null; refused → the permission', async () => {
      const calls: { url: string; auth: string | undefined; redirect: string | undefined }[] = [];
      const fetchFn: FetchLike = async (url, init) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        calls.push({ url, auth: headers.authorization, redirect: init.redirect });
        const path = new URL(url).pathname;
        if (path === '/user') return new Response(JSON.stringify({ login: 'octo' }), { status: 200 });
        if (path === '/repos/octo/shop/actions/jobs/7/logs') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://results-receiver.actions.githubusercontent.com/logs/7?sig=x' },
          });
        }
        if (path === '/logs/7') return new Response('2026-12-10T06:00:00.0000000Z hello\n', { status: 200 });
        if (path === '/repos/octo/shop/actions/jobs/8/logs') return new Response(null, { status: 410 });
        if (path === '/repos/octo/shop/actions/jobs/9/logs') return new Response('{}', { status: 403 });
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      };
      const p = provider(fetchFn);
      expect(await p.ciJobLog('shop', '7')).toBe('2026-12-10T06:00:00.0000000Z hello\n');
      const logCalls = calls.filter((c) => c.url.includes('/logs'));
      expect(logCalls).toEqual([
        {
          url: 'https://api.github.com/repos/octo/shop/actions/jobs/7/logs',
          auth: `Bearer ${TOKEN}`,
          redirect: 'manual',
        },
        {
          url: 'https://results-receiver.actions.githubusercontent.com/logs/7?sig=x',
          auth: undefined,
          redirect: 'manual',
        },
      ]);
      expect(await p.ciJobLog('shop', '8')).toBeNull();
      expect(await p.ciJobLog('shop', '404')).toBeNull();
      await expect(p.ciJobLog('shop', '9')).rejects.toThrow("needs the repository permission 'Actions: Read'");
    });

    it('ciArtifacts lists all pages; ciArtifactZip streams the zip, the token only to the API (VM-3094)', async () => {
      const calls: { url: string; auth: string | undefined }[] = [];
      const item = (id: number) => ({
        id,
        name: `a${id}`,
        size_in_bytes: 10,
        expired: id === 101,
        created_at: '2026-12-10T00:00:00Z',
        expires_at: '2026-12-24T00:00:00Z',
      });
      const fetchFn: FetchLike = async (url, init) => {
        calls.push({ url, auth: ((init.headers ?? {}) as Record<string, string>).authorization });
        const u = new URL(url);
        const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
        if (u.pathname === '/user') return json({ login: 'octo' });
        if (u.pathname === '/repos/octo/shop/actions/runs/7/artifacts') {
          const second = u.searchParams.get('page') === '2';
          return json({ artifacts: second ? [item(101)] : Array.from({ length: 100 }, (_, i) => item(i + 1)) });
        }
        if (u.pathname === '/repos/octo/shop/actions/runs/9/artifacts') return json({ message: 'no' }, 403);
        const id = /^\/repos\/octo\/shop\/actions\/artifacts\/(\d+)\/zip$/.exec(u.pathname)?.[1];
        if (id === '101') return new Response(null, { status: 410 });
        if (id === '9') return json({ message: 'no' }, 403);
        if (id) {
          const location = `https://storage.example.com/${id}?sig=fake-signature`;
          return new Response(null, { status: 302, headers: { location } });
        }
        if (u.pathname === '/1') return new Response('PK-zip');
        if (u.pathname === '/3') {
          const broken = new ReadableStream({ pull: (c) => c.error(new Error('cut off at ?sig=fake-signature')) });
          return new Response(broken);
        }
        return new Response('gone', { status: 403 });
      };
      const p = provider(fetchFn);
      const read = async (id: string) => {
        const parts: Uint8Array[] = [];
        for await (const chunk of (await p.ciArtifactZip('shop', id))!) parts.push(chunk);
        return Buffer.concat(parts).toString();
      };
      const list = await p.ciArtifacts('shop', '7');
      expect(list).toHaveLength(101);
      expect(list.at(-1)).toEqual({
        id: '101',
        name: 'a101',
        size: 10,
        expired: true,
        created_at: '2026-12-10T00:00:00Z',
        expires_at: '2026-12-24T00:00:00Z',
      });
      expect(await read('1')).toBe('PK-zip');
      expect(calls.at(-2)!.auth).toBe(`Bearer ${TOKEN}`);
      expect(calls.at(-1)).toEqual({ url: 'https://storage.example.com/1?sig=fake-signature', auth: undefined });
      expect(await p.ciArtifactZip('shop', '101')).toBeNull();
      await expect(p.ciArtifacts('shop', '9')).rejects.toThrow("needs the repository permission 'Actions: Read'");
      await expect(p.ciArtifactZip('shop', '9')).rejects.toThrow("needs the repository permission 'Actions: Read'");
      // The storage refusing its own address is no missing permission; its address is never shown.
      await expect(p.ciArtifactZip('shop', '2')).rejects.toThrow(/GitHub error on .*\/2\/zip \(403\)/);
      await expect(read('3')).rejects.toThrow(
        /^GitHub: reading \/repos\/octo\/shop\/actions\/artifacts\/3\/zip failed: request failed$/,
      );
    });

    it('checkAnnotations lists a check run annotations; none → empty (VM-1469)', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/shop/check-runs/148929451151/annotations': () => [
          200,
          [
            {
              path: '.github',
              start_line: 3101,
              annotation_level: 'failure',
              title: 'gate: e2e failed',
              message: 'node scripts/e2e-select.mjs --run',
            },
          ],
        ],
        'GET /repos/octo/shop/check-runs/9/annotations': () => [
          403,
          { message: 'Resource not accessible by integration' },
        ],
      });
      expect(await provider(s.fetchFn).checkAnnotations('shop', '148929451151')).toEqual([
        {
          level: 'failure',
          path: '.github',
          line: 3101,
          title: 'gate: e2e failed',
          message: 'node scripts/e2e-select.mjs --run',
        },
      ]);
      expect(await provider(s.fetchFn).checkAnnotations('shop', '1')).toEqual([]);
      await expect(provider(s.fetchFn).checkAnnotations('shop', '9')).rejects.toThrow("'Checks: Read'");
    });

    it("errors name the permission to add, the missing workflow or GitHub's refusal", async () => {
      const denied = scripted({
        ...me,
        'POST /repos/octo/shop/actions/workflows/nightly.yml/dispatches': () => [
          403,
          { message: 'Resource not accessible by integration' },
        ],
        'GET /repos/octo/shop/actions/runs': () => [403, { message: 'Resource not accessible by integration' }],
      });
      await expect(
        provider(denied.fetchFn).dispatchWorkflow('shop', { workflow: 'nightly.yml', ref: 'develop' }),
      ).rejects.toThrow("needs the repository permission 'Actions: Read and write'");
      await expect(provider(denied.fetchFn).ciRuns('shop')).rejects.toThrow(
        "needs the repository permission 'Actions: Read'",
      );
      const missing = scripted(me);
      await expect(
        provider(missing.fetchFn).dispatchWorkflow('shop', { workflow: 'nope.yml', ref: 'develop' }),
      ).rejects.toThrow('workflow nope.yml not found in shop');
      const noTrigger = scripted({
        ...me,
        'POST /repos/octo/shop/actions/workflows/ci.yml/dispatches': () => [
          422,
          { message: "Workflow does not have 'workflow_dispatch' trigger" },
        ],
      });
      const err = await provider(noTrigger.fetchFn)
        .dispatchWorkflow('shop', { workflow: 'ci.yml', ref: 'develop' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitProviderError);
      expect(String(err)).toContain("Workflow does not have 'workflow_dispatch' trigger");
    });
  });

  describe('pipeline git steps (VM-1359)', () => {
    const MAIN = '1111111111111111111111111111111111111111';
    const TAGOBJ = '2222222222222222222222222222222222222222';

    it('mergeBranch with noFastForward writes a merge commit where a fast-forward would do', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: 'base1' } }],
        'GET /repos/octo/app/git/ref/heads/develop': () => [200, { object: { sha: 'head1' } }],
        'GET /repos/octo/app/compare/main...develop': () => [200, { status: 'ahead', ahead_by: 3, files: [] }],
        'POST /repos/octo/app/merges': () => [201, { sha: 'merge9' }],
      });
      const r = await provider(s.fetchFn).mergeBranch({
        repo: 'app',
        head: 'develop',
        base: 'main',
        title: 'Release 1.2',
        noFastForward: true,
      });
      expect(r).toEqual({ status: 'merged', sha: 'merge9' });
      expect(s.calls.some((c) => c.method === 'PATCH')).toBe(false);
      expect(s.calls.find((c) => c.path.endsWith('/merges'))!.body).toEqual({
        base: 'main',
        head: 'develop',
        commit_message: 'Release 1.2',
      });
    });

    it('mergeBranch with sha merges the tested commit, not the moved tip; recentCommits lists the branch (VM-1405)', async () => {
      const TESTED = '3333333333333333333333333333333333333333';
      const FOREIGN = '4'.repeat(40);
      const s = scripted({
        ...me,
        'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: MAIN } }],
        'GET /repos/octo/app/git/ref/heads/develop': () => [200, { object: { sha: 'tip9' } }],
        [`GET /repos/octo/app/commits/${TESTED.slice(0, 12)}`]: () => [200, { sha: TESTED }],
        [`GET /repos/octo/app/compare/main...${TESTED}`]: () => [200, { status: 'ahead', ahead_by: 2, files: [] }],
        // VM-1788: the tip is ahead of a commit of the branch; another branch's commit has diverged from it.
        [`GET /repos/octo/app/compare/${TESTED}...tip9`]: () => [200, { status: 'ahead', ahead_by: 1, files: [] }],
        [`GET /repos/octo/app/commits/${FOREIGN}`]: () => [200, { sha: FOREIGN }],
        [`GET /repos/octo/app/compare/${FOREIGN}...tip9`]: () => [200, { status: 'diverged', ahead_by: 1, files: [] }],
        'PATCH /repos/octo/app/git/refs/heads/main': () => [200, { object: { sha: TESTED } }],
        'GET /repos/octo/app/commits': () => [200, [{ sha: 'tip9' }, { sha: TESTED }]],
      });
      const gh = provider(s.fetchFn);
      expect(gh.capabilities.mergeCommit).toBe(true);
      const ff = await gh.mergeBranch({
        repo: 'app',
        head: 'develop',
        base: 'main',
        title: 'x',
        sha: TESTED.slice(0, 12),
      });
      expect(ff).toEqual({ status: 'fast_forward', sha: TESTED });
      expect(s.calls.find((c) => c.method === 'PATCH')!.body).toEqual({ sha: TESTED, force: false });
      // A merge commit names the commit, not the branch.
      const merged = scripted({
        ...me,
        'GET /repos/octo/app/git/ref/heads/main': () => [200, { object: { sha: MAIN } }],
        'GET /repos/octo/app/git/ref/heads/develop': () => [200, { object: { sha: 'tip9' } }],
        [`GET /repos/octo/app/commits/${TESTED}`]: () => [200, { sha: TESTED }],
        [`GET /repos/octo/app/compare/main...${TESTED}`]: () => [200, { status: 'diverged', ahead_by: 2, files: [] }],
        [`GET /repos/octo/app/compare/${TESTED}...tip9`]: () => [200, { status: 'ahead', ahead_by: 1, files: [] }],
        'POST /repos/octo/app/merges': () => [201, { sha: 'merge9' }],
      });
      expect(
        await provider(merged.fetchFn).mergeBranch({
          repo: 'app',
          head: 'develop',
          base: 'main',
          title: 'N',
          sha: TESTED,
        }),
      ).toEqual({ status: 'merged', sha: 'merge9' });
      expect(merged.calls.find((c) => c.path.endsWith('/merges'))!.body).toEqual({
        base: 'main',
        head: TESTED,
        commit_message: 'N',
      });
      expect(await gh.recentCommits('app', 'develop', 50)).toEqual(['tip9', TESTED]);
      expect(s.calls.at(-1)!.path).toBe('/repos/octo/app/commits?sha=develop&per_page=50');
      expect(await gh.recentCommits('app', 'gone', 50)).toBeNull();
      expect(
        await gh.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: 'f'.repeat(40) }),
      ).toEqual({ status: 'missing', message: `commit ${'f'.repeat(40)} not found in app` });
      // VM-1788: a commit that is not on the branch (another branch's) is refused; the ref does not move.
      const patches = s.calls.filter((c) => c.method === 'PATCH').length;
      expect(await gh.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: FOREIGN })).toEqual({
        status: 'missing',
        message: `commit ${FOREIGN} is not on branch develop of app: only a commit of the branch is merged`,
      });
      expect(s.calls.filter((c) => c.method !== 'GET').length).toBe(patches);
    });

    it('createTag: an annotated tag object, then the ref; lightweight without a message; never moved', async () => {
      let tagRef: { object: { sha: string; type: string } } | null = null;
      const s = scripted({
        ...me,
        'GET /repos/octo/app/git/ref/tags/v1.2.0': () => (tagRef ? [200, tagRef] : [404, { message: 'Not Found' }]),
        'GET /repos/octo/app/commits/main': () => [200, { sha: MAIN }],
        'POST /repos/octo/app/git/tags': () => [201, { sha: TAGOBJ }],
        'POST /repos/octo/app/git/refs': (c) => {
          tagRef = { object: { sha: (c.body as { sha: string }).sha, type: 'tag' } };
          return [201, { ref: 'refs/tags/v1.2.0' }];
        },
        [`GET /repos/octo/app/git/tags/${TAGOBJ}`]: () => [200, { object: { sha: MAIN, type: 'commit' } }],
      });
      const gh = provider(s.fetchFn);
      const identity = { name: 'Release Bot', email: 'release@example.com' };
      expect(
        await gh.createTag({ repo: 'app', name: 'v1.2.0', ref: 'main', message: 'Release 1.2.0', identity }),
      ).toEqual({ status: 'created', sha: MAIN });
      expect(s.calls.find((c) => c.path.endsWith('/git/tags'))!.body).toMatchObject({
        tag: 'v1.2.0',
        message: 'Release 1.2.0',
        object: MAIN,
        type: 'commit',
        tagger: { name: 'Release Bot', email: 'release@example.com' },
      });
      expect(s.calls.find((c) => c.path.endsWith('/git/refs'))!.body).toEqual({ ref: 'refs/tags/v1.2.0', sha: TAGOBJ });
      // The annotated tag dereferences to its commit; a second create is `exists` and sends nothing.
      expect(await gh.tagSha('app', 'v1.2.0')).toBe(MAIN);
      const posts = s.calls.filter((c) => c.method === 'POST').length;
      expect(await gh.createTag({ repo: 'app', name: 'v1.2.0', ref: 'main' })).toEqual({ status: 'exists', sha: MAIN });
      expect(s.calls.filter((c) => c.method === 'POST').length).toBe(posts);
      // Lightweight: the ref points at the commit; a missing ref is `missing`.
      const light = scripted({
        ...me,
        'GET /repos/octo/app/commits/abc1234': () => [200, { sha: MAIN }],
        'POST /repos/octo/app/git/refs': () => [201, {}],
      });
      expect(await provider(light.fetchFn).createTag({ repo: 'app', name: 'v2', ref: 'abc1234' })).toEqual({
        status: 'created',
        sha: MAIN,
      });
      expect(light.calls.find((c) => c.method === 'POST')!.body).toEqual({ ref: 'refs/tags/v2', sha: MAIN });
      expect(light.calls.some((c) => c.path.endsWith('/git/tags'))).toBe(false);
      expect(await provider(light.fetchFn).createTag({ repo: 'app', name: 'v3', ref: 'gone' })).toEqual({
        status: 'missing',
        message: 'ref gone not found in app',
      });
    });

    it('releaseUrl: the address of the release of a tag, null without one (VM-3119)', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/app/releases/tags/v1.0.0': () => [200, { html_url: 'https://github.com/octo/app/releases/1' }],
        'GET /repos/octo/app/releases/tags/v2': () => [404, { message: 'Not Found' }],
      });
      expect(await provider(s.fetchFn).releaseUrl('app', 'v1.0.0')).toBe('https://github.com/octo/app/releases/1');
      expect(await provider(s.fetchFn).releaseUrl('app', 'v2')).toBeNull();
    });

    it('tagsAt: lightweight tags at the commit and annotated ones dereferenced, sorted (VM-1846)', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/app/git/matching-refs/tags': () => [
          200,
          [
            { ref: 'refs/tags/0.5.1-nightly.20261213', object: { sha: MAIN, type: 'commit' } },
            { ref: 'refs/tags/0.5.1-nightly.20261212', object: { sha: 'f'.repeat(40), type: 'commit' } },
            { ref: 'refs/tags/v0.5.0', object: { sha: TAGOBJ, type: 'tag' } },
          ],
        ],
        [`GET /repos/octo/app/git/tags/${TAGOBJ}`]: () => [200, { object: { sha: MAIN, type: 'commit' } }],
      });
      expect(await provider(s.fetchFn).tagsAt('app', MAIN)).toEqual(['0.5.1-nightly.20261213', 'v0.5.0']);
      expect(s.calls.find((c) => c.path.includes('matching-refs'))!.path).toBe(
        '/repos/octo/app/git/matching-refs/tags?per_page=100&page=1',
      );
      expect(await provider(s.fetchFn).tagsAt('app', 'e'.repeat(40))).toEqual([]);
    });

    it("createTag: a ruleset refusing the tag is an error with GitHub's message", async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/app/commits/main': () => [200, { sha: MAIN }],
        'POST /repos/octo/app/git/refs': () => [422, { message: 'Repository rule violations found' }],
      });
      await expect(provider(s.fetchFn).createTag({ repo: 'app', name: 'v1', ref: 'main' })).rejects.toMatchObject({
        code: 'invalid',
        message: expect.stringContaining('Repository rule violations found'),
      });
    });

    it('readFile: a file of a branch through the contents API; big files through the blob; missing → null (VM-1361)', async () => {
      const b64 = (t: string) => Buffer.from(t).toString('base64');
      const s = scripted({
        ...me,
        'GET /repos/octo/app/contents/package.json': (c) =>
          c.path.endsWith('?ref=develop')
            ? [200, { type: 'file', encoding: 'base64', content: b64('{"version":"0.5.1"}\n'), sha: 'blob1' }]
            : [404, { message: 'No commit found for the ref main' }],
        'GET /repos/octo/app/contents/docs/big.md': () => [
          200,
          { type: 'file', encoding: 'none', content: '', sha: 'big1' },
        ],
        'GET /repos/octo/app/git/blobs/big1': () => [200, { content: b64('big'), encoding: 'base64' }],
        'GET /repos/octo/app/contents/docs': () => [200, [{ type: 'file', name: 'big.md' }]],
      });
      const gh = provider(s.fetchFn);
      expect(await gh.readFile({ repo: 'app', path: 'package.json', branch: 'develop' })).toEqual({
        content: '{"version":"0.5.1"}\n',
        sha: 'blob1',
      });
      expect(s.calls.at(-1)!.path).toBe('/repos/octo/app/contents/package.json?ref=develop');
      expect(await gh.readFile({ repo: 'app', path: 'package.json' })).toBeNull();
      expect(await gh.readFile({ repo: 'app', path: 'docs/big.md', branch: 'main' })).toEqual({
        content: 'big',
        sha: 'big1',
      });
      expect(await gh.readFile({ repo: 'app', path: 'docs', branch: 'main' })).toBeNull();
    });

    it('commitChecks: the checks of the commit a tag or sha names', async () => {
      const s = scripted({
        ...me,
        'GET /repos/octo/app/commits/v1.2.0': () => [200, { sha: MAIN }],
        [`GET /repos/octo/app/commits/${MAIN}/check-runs`]: () => [200, ciFixture('check-runs-failed')],
        [`GET /repos/octo/app/commits/${MAIN}/status`]: () => [200, ciFixture('status-failed')],
      });
      const gh = provider(s.fetchFn);
      const checks = await gh.commitChecks('app', 'v1.2.0');
      expect(checks?.sha).toBe(MAIN);
      expect(checks?.checks.filter((c) => c.state === 'failure').map((c) => c.name)).toEqual(['gate', 'ci/external']);
      expect(await gh.commitChecks('app', 'nope')).toBeNull();
    });

    describe('check_ci counts each check by the newest run of its workflow (VM-3073)', () => {
      type Job = [name: string, conclusion: string | null, started?: string];
      type Run = { id: number; at: string; jobs: Job[]; [k: string]: unknown };
      const time = (hhmm: string) => `2026-12-25T${hhmm}:00Z`;
      /** The commit's workflow runs, `at` their creation; `runsStatus` is what listing them answers. */
      const github = (runs: Run[], runsStatus = 200) => {
        const s = scripted({
          ...me,
          'GET /repos/octo/app/commits/main': () => [200, { sha: MAIN }],
          [`GET /repos/octo/app/commits/${MAIN}/status`]: () => [200, { statuses: [], total_count: 0 }],
          [`GET /repos/octo/app/commits/${MAIN}/check-runs`]: () => {
            const check_runs = runs.flatMap((r) =>
              r.jobs.map(([name, conclusion, started]) => ({
                name,
                status: conclusion ? 'completed' : 'in_progress',
                conclusion,
                started_at: time(started ?? r.at),
                check_suite: { id: r.id * 10 },
              })),
            );
            return [200, { check_runs, total_count: check_runs.length }];
          },
          'GET /repos/octo/app/actions/runs': () => [
            runsStatus,
            {
              message: 'Resource not accessible by integration',
              workflow_runs: runs.map(({ jobs, at, ...r }) => ({
                workflow_id: 1,
                name: 'CI',
                check_suite_id: r.id * 10,
                status: jobs.some((j) => j[1] === null) ? 'in_progress' : 'completed',
                created_at: time(at),
                run_started_at: time(at),
                run_attempt: 1,
                ...r,
              })),
            },
          ],
        });
        const git = provider(s.fetchFn);
        const target = new GitTarget({
          resolve: async () => ({ integration: 'github', repo: 'app', label: 'workspace', git, scrub: (x) => x }),
        });
        const step = { name: 'ci', target: { git: { action: 'check_ci', ref: 'main' } } } as unknown as PipelineStep;
        return { ...s, target, step };
      };
      /** The verdict of a real run, which the dry run (`vibem pipeline test`) must share: '' = green. */
      const verdictOf = async (runs: Run[], runsStatus?: number) => {
        const { target, step } = github(runs, runsStatus);
        const real = await target.run(stepContext(step));
        const [dry] = await target.dryRun(step, stepContext(step).pipeline);
        expect(dry!.status).toBe(real.exit_code === 0 ? 'ok' : 'warn');
        if (real.exit_code === 0) return '';
        const why = real.error!.replace(/^.*not green: /, '');
        expect(dry!.detail).toContain(why);
        return why;
      };
      const red: Run = {
        id: 1,
        at: '10:00',
        event: 'push',
        jobs: [
          ['macOS', 'cancelled'],
          ['Gate', 'failure', '10:20'],
        ],
      };
      const green = (at: string, extra: Partial<Run> = {}): Run => ({
        id: 2,
        at,
        event: 'workflow_dispatch',
        jobs: [
          ['macOS', 'success'],
          ['Gate', 'success'],
        ],
        ...extra,
      });

      it('an old cancelled and failed run, a newer green one: green, also when they overlapped', async () => {
        expect(await verdictOf([green('11:00'), red])).toBe('');
        expect(await verdictOf([green('10:05'), red])).toBe('');
      });

      it('an old green run, a newer red or running one: not green', async () => {
        expect(await verdictOf([green('09:00'), red])).toMatch(/failing: Gate.*macOS/);
        const running = { ...red, jobs: [['macOS', null]] as Job[] };
        expect(await verdictOf([green('09:00'), running])).toMatch(/still running: macOS/);
        // Between two jobs no check of the running run is open.
        const between = { ...red, status: 'in_progress', jobs: [['macOS', 'success']] as Job[] };
        expect(await verdictOf([green('09:00'), between])).toMatch(/still running: CI/);
      });

      it('a failure stays when the newer run lacks the check, skipped it, still runs or is of another workflow', async () => {
        const only = (...jobs: Job[]) => green('11:00', { jobs });
        expect(await verdictOf([only(['macOS', 'success']), red])).toBe('failing: Gate');
        expect(await verdictOf([only(['macOS', 'success'], ['Gate', 'skipped']), red])).toBe('failing: Gate');
        expect(await verdictOf([green('11:00', { status: 'in_progress' }), red])).toMatch(/failing: Gate/);
        expect(await verdictOf([green('11:00', { workflow_id: 2 }), red])).toMatch(/failing: Gate/);
      });

      it('after "Re-run failed jobs" of the old run a result it kept does not replace a newer failure', async () => {
        const rerun = (jobs: Job[]): Run => ({
          id: 1,
          at: '10:00',
          run_attempt: 2,
          run_started_at: time('12:00'),
          jobs,
        });
        const other = green('11:00', {
          jobs: [
            ['macOS', 'failure'],
            ['Gate', 'failure'],
          ],
        });
        const kept = rerun([
          ['macOS', 'success', '10:00'],
          ['Gate', 'success', '12:05'],
        ]);
        expect(await verdictOf([other, kept])).toBe('failing: macOS');
        const all = rerun([
          ['macOS', 'success', '12:00'],
          ['Gate', 'success', '12:05'],
        ]);
        expect(await verdictOf([other, all])).toBe('');
      });

      it('without Actions read access every check counts; one run needs no list of runs', async () => {
        expect(await verdictOf([green('11:00'), red], 403)).toMatch(/failing: Gate/);
        const one = github([green('11:00')]);
        expect(await one.target.run(stepContext(one.step))).toMatchObject({ exit_code: 0 });
        expect(one.calls.some((c) => c.path.includes('/actions/runs'))).toBe(false);
      });
    });

    it('rerunWorkflow: all or the failed jobs; a missing right and a refusal told apart (VM-3073)', async () => {
      let answer: [number, unknown?] = [201, {}];
      const s = scripted({
        ...me,
        'POST /repos/octo/app/actions/runs/7/rerun': () => answer,
        'POST /repos/octo/app/actions/runs/7/rerun-failed-jobs': () => answer,
        'GET /repos/octo/app/actions/runs/7': () => [200, { id: 7, status: 'queued', run_attempt: 2 }],
      });
      const gh = provider(s.fetchFn);
      expect(await gh.rerunWorkflow('app', '7')).toMatchObject({ id: '7', status: 'queued', attempt: 2 });
      await gh.rerunWorkflow('app', '7', { failed: true });
      expect(s.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
        '/repos/octo/app/actions/runs/7/rerun',
        '/repos/octo/app/actions/runs/7/rerun-failed-jobs',
      ]);
      answer = [403, { message: 'Resource not accessible by integration' }];
      await expect(gh.rerunWorkflow('app', '7')).rejects.toThrow("'Actions: Read and write'");
      answer = [403, { message: 'This workflow is already running' }];
      await expect(gh.rerunWorkflow('app', '7')).rejects.toThrow('already running');
      await expect(gh.rerunWorkflow('app', '8')).rejects.toThrow('CI run 8 not found');
    });

    it('cancelWorkflow: cancel and force-cancel; one accepted is enough (VM-3163)', async () => {
      let cancel: [number, unknown?] = [202, {}];
      let force: [number, unknown?] = [202, {}];
      const s = scripted({
        ...me,
        'POST /repos/octo/app/actions/runs/7/cancel': () => cancel,
        'POST /repos/octo/app/actions/runs/7/force-cancel': () => force,
      });
      const gh = provider(s.fetchFn);
      await gh.cancelWorkflow('app', '7');
      expect(s.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
        '/repos/octo/app/actions/runs/7/cancel',
        '/repos/octo/app/actions/runs/7/force-cancel',
      ]);
      force = [500, {}];
      await gh.cancelWorkflow('app', '7');
      force = [409, {}];
      cancel = [409, { message: 'Cannot cancel a workflow run that is completed' }];
      await expect(gh.cancelWorkflow('app', '7')).rejects.toThrow('is completed');
      cancel = [403, { message: 'Resource not accessible by integration' }];
      await expect(gh.cancelWorkflow('app', '7')).rejects.toThrow("'Actions: Read and write'");
      await expect(gh.cancelWorkflow('app', '8')).rejects.toThrow('CI run 8 not found');
    });

    describe('commitChecks answers every check or fails: none reported counts as green (VM-2463)', () => {
      type Answer = [number, unknown];
      const runsOf = (n: number, last = 'success') =>
        Array.from({ length: n }, (_, i) => ({
          id: i + 1,
          name: `test (${i + 1})`,
          status: 'completed',
          conclusion: i + 1 === n ? last : 'success',
        }));
      const denied: Answer = [403, { message: 'Resource not accessible by personal access token' }];
      const none: Answer = [200, { statuses: [], total_count: 0 }];
      /** A list answered page by page. */
      const paged = (key: string, all: unknown[]) => (page: number, per: number) =>
        [200, { total_count: all.length, [key]: all.slice((page - 1) * per, page * per) }] as Answer;
      const github = (
        runs: (page: number, per: number) => Answer,
        statuses: (page: number, per: number) => Answer = () => none,
      ) => {
        const git = provider(async (url) => {
          const u = new URL(url);
          const at = [Number(u.searchParams.get('page') ?? 1), Number(u.searchParams.get('per_page') ?? 30)] as const;
          const [status, body] = u.pathname.endsWith('/check-runs')
            ? runs(...at)
            : u.pathname.endsWith('/status')
              ? statuses(...at)
              : u.pathname.endsWith('/commits/develop')
                ? [200, { sha: MAIN }]
                : [200, { login: 'octo', type: 'Organization' }];
          return new Response(JSON.stringify(body), { status });
        });
        const target = new GitTarget({
          resolve: async () => ({ integration: 'github', repo: 'app', label: 'workspace', git, scrub: (x) => x }),
        });
        const step = { name: 'ci', target: { git: { action: 'check_ci', ref: 'develop' } } } as unknown as PipelineStep;
        return { git, checkCi: () => target.run(stepContext(step)) };
      };

      it('a refused list fails the pipeline step and names the permission', async () => {
        const noRuns = github(() => denied);
        expect(await noRuns.checkCi()).toMatchObject({
          exit_code: 1,
          error: expect.stringContaining("'Checks: Read'"),
        });
        const noStatuses = github(paged('check_runs', runsOf(1)), () => denied);
        expect(await noStatuses.checkCi()).toMatchObject({
          exit_code: 1,
          error: expect.stringContaining("'Commit statuses: Read'"),
        });
        const limited = github(() => [403, { message: 'API rate limit exceeded' }]);
        expect(await limited.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('rate limit') });
        // Who only wants the commit still gets it.
        expect(await noRuns.git.commitChecks('app', 'develop', { partial: true })).toEqual({ sha: MAIN, checks: [] });
      });

      it('a failure after the first 100 check runs or statuses fails the step', async () => {
        const runs = github(paged('check_runs', runsOf(101, 'failure')));
        expect(await runs.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('test (101)') });
        const contexts = Array.from({ length: 101 }, (_, i) => ({
          context: `ci/${i + 1}`,
          state: i === 100 ? 'failure' : 'success',
        }));
        const statuses = github(paged('check_runs', runsOf(1)), paged('statuses', contexts));
        expect(await statuses.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('ci/101') });
        expect(await github(paged('check_runs', runsOf(200))).checkCi()).toMatchObject({ exit_code: 0 });
      });

      it('more checks than are read fail the step', async () => {
        const r = await github(paged('check_runs', runsOf(2001))).checkCi();
        expect(r).toMatchObject({ exit_code: 1, error: expect.stringContaining('more than 2000 check runs') });
      });
    });
  });
});
