// Bitbucket Cloud provider (task VM-1160) against a scripted API 2.0: repos in a workspace, commits through
// `POST /src` (multipart), pull requests and their comments and verdicts, git credentials per auth kind.
import { describe, expect, it } from 'vitest';
import { BitbucketProvider } from './bitbucket.js';
import type { FetchLike } from './fetch.js';

const TOKEN = 'bb-token-not-real';
type Handler = (req: { url: URL; init: RequestInit }) => [number, unknown?, Record<string, string>?];

function scripted(handlers: Record<string, Handler>) {
  const calls: { method: string; path: string; auth: string; body: RequestInit['body'] }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/2\.0/, '');
    const method = init.method ?? 'GET';
    calls.push({
      method,
      path: path + u.search,
      auth: String((init.headers as Record<string, string>).authorization ?? ''),
      body: init.body,
    });
    const h = handlers[`${method} ${path}`];
    const [status, body, headers] = h ? h({ url: u, init }) : [404, { type: 'error', error: { message: 'Not found' } }];
    const text = typeof body === 'string' ? body : body === undefined ? null : JSON.stringify(body);
    return Promise.resolve(new Response(status === 204 ? null : text, { status, headers: headers ?? {} }));
  };
  return { calls, fetchFn };
}

const provider = (fetchFn: FetchLike, opts: { username?: string } = {}) =>
  new BitbucketProvider({ workspace: 'acme', token: () => TOKEN, fetch: fetchFn, ...opts });

const R = '/repositories/acme/app';
const repoJson = {
  slug: 'app',
  full_name: 'acme/app',
  is_private: true,
  mainbranch: { name: 'main' },
  links: {
    html: { href: 'https://bitbucket.org/acme/app' },
    clone: [
      { name: 'https', href: 'https://ann@bitbucket.org/acme/app.git' },
      { name: 'ssh', href: 'git@bitbucket.org:acme/app.git' },
    ],
  },
};
const SHA = 'a'.repeat(40);

describe('BitbucketProvider (VM-1160)', () => {
  it('only Bitbucket Cloud, and only with a workspace', () => {
    expect(() => new BitbucketProvider({ url: 'https://bb.example.com', workspace: 'w', token: () => 't' })).toThrow(
      /only Bitbucket Cloud/,
    );
    expect(() => new BitbucketProvider({ workspace: ' ', token: () => 't' })).toThrow(/needs the workspace/);
  });

  it('check: the workspace, degraded notes; Bearer for access tokens, Basic for a user', async () => {
    const s = scripted({ 'GET /workspaces/acme': () => [200, { slug: 'acme' }] });
    const st = await provider(s.fetchFn).check();
    expect(st).toMatchObject({ kind: 'bitbucket', ok: true, owner: 'acme', url: 'https://bitbucket.org' });
    expect(st.degraded?.join(' ')).toMatch(/access token has no account/);
    expect(s.calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
    await provider(s.fetchFn, { username: 'ann' }).check();
    expect(s.calls[1]!.auth).toBe(`Basic ${Buffer.from(`ann:${TOKEN}`).toString('base64')}`);
    expect((await provider(s.fetchFn, { username: 'ann' }).check()).degraded?.join(' ')).not.toMatch(/no account/);
    const missing = await provider(scripted({}).fetchFn).check();
    expect(missing).toMatchObject({ ok: false, error: 'Bitbucket workspace "acme" does not exist' });
  });

  it('git credentials: x-token-auth, the API-token user for an e-mail, else the account name', async () => {
    expect(await provider(scripted({}).fetchFn).gitCredential()).toEqual({ username: 'x-token-auth', password: TOKEN });
    expect(await provider(scripted({}).fetchFn, { username: 'ann@example.com' }).gitCredential()).toEqual({
      username: 'x-bitbucket-api-token-auth',
      password: TOKEN,
    });
    expect((await provider(scripted({}).fetchFn, { username: 'ann' }).gitCredential())?.username).toBe('ann');
  });

  it('repos: create (taken name = exists), read with a clean clone URL and emptiness, delete', async () => {
    let branches: unknown[] = [];
    const s = scripted({
      [`POST ${R}`]: () => [200, repoJson],
      'POST /repositories/acme/taken': () => [
        400,
        { type: 'error', error: { message: 'Repository with this Slug and Owner already exists.' } },
      ],
      [`GET ${R}`]: () => [200, repoJson],
      [`GET ${R}/refs/branches`]: () => [200, { values: branches }],
      [`DELETE ${R}`]: () => [204],
    });
    const p = provider(s.fetchFn);
    const made = await p.createRepo({ name: 'app', description: 'd' });
    expect(made).toMatchObject({ fullName: 'acme/app', cloneUrl: 'https://bitbucket.org/acme/app.git', empty: true });
    expect(s.calls[0]!.body).toBe(JSON.stringify({ scm: 'git', name: 'app', description: 'd', is_private: true }));
    await expect(p.createRepo({ name: 'taken' })).rejects.toMatchObject({ code: 'exists' });
    expect(await p.getRepo('app')).toMatchObject({ empty: true, sshUrl: 'git@bitbucket.org:acme/app.git' });
    branches = [{ name: 'main' }];
    expect((await p.getRepo('App'))?.empty).toBe(false);
    expect(await p.getRepo('nope')).toBeNull();
    expect(await p.deleteRepo('app')).toBe(true);
    expect(await p.deleteRepo('nope')).toBe(false);
  });

  it('commits through /src in one multipart request; unchanged files are skipped; reads files and heads', async () => {
    const files: Record<string, string> = { 'a.txt': 'same' };
    let head: string | null = SHA;
    const s = scripted({
      [`GET ${R}`]: () => [200, repoJson],
      [`GET ${R}/refs/branches/main`]: () => (head ? [200, { target: { hash: head } }] : [404]),
      [`POST ${R}/src`]: () => [
        201,
        undefined,
        { location: `https://api.bitbucket.org/2.0${R}/commit/${'b'.repeat(40)}` },
      ],
    });
    const fetchWithFiles: FetchLike = (url, init) => {
      const m = /\/src\/main\/(.+)$/.exec(new URL(url).pathname);
      if (m && (init.method ?? 'GET') === 'GET') {
        const f = files[decodeURIComponent(m[1]!)];
        return Promise.resolve(new Response(f ?? 'Not found', { status: f === undefined ? 404 : 200 }));
      }
      return s.fetchFn(url, init);
    };
    const p = provider(fetchWithFiles);
    const r = await p.commitFiles({
      repo: 'app',
      message: 'm',
      files: [
        { path: 'a.txt', content: 'same' },
        { path: 'dir/b.txt', content: 'new' },
      ],
      author: { name: 'Bot', email: 'bot@example.invalid' },
    });
    expect(r).toEqual({ commit: 'b'.repeat(40), changed: ['dir/b.txt'] });
    const form = s.calls.find((c) => c.method === 'POST')!.body as FormData;
    expect(form.get('dir/b.txt')).toBe('new');
    expect(form.get('a.txt')).toBeNull();
    expect(form.get('author')).toBe('Bot <bot@example.invalid>');
    expect(form.get('parents')).toBe(SHA);
    expect(await p.commitFiles({ repo: 'app', message: 'm', files: [{ path: 'a.txt', content: 'same' }] })).toEqual({
      commit: null,
      changed: [],
    });
    // An empty repo: no parent, every file goes in (seeding).
    head = null;
    await p.seedFiles({ repo: 'app', message: 'seed', files: [{ path: 'a.txt', content: 'same' }] });
    const seed = s.calls.filter((c) => c.method === 'POST').at(-1)!.body as FormData;
    expect(seed.get('parents')).toBeNull();
    expect(seed.get('a.txt')).toBe('same');
    expect(await p.readFile({ repo: 'app', path: 'a.txt' })).toMatchObject({ content: 'same' });
    expect(await p.readFile({ repo: 'app', path: 'missing.txt' })).toBeNull();
    expect(await p.branchHead('app', 'main')).toBeNull();
  });

  it('a refused commit names Bitbucket’s message', async () => {
    const s = scripted({
      [`GET ${R}`]: () => [200, repoJson],
      [`POST ${R}/src`]: () => [403, { type: 'error', error: { message: 'Access denied' } }],
    });
    await expect(
      provider(s.fetchFn).seedFiles({ repo: 'app', message: 'm', files: [{ path: 'x', content: 'y' }] }),
    ).rejects.toMatchObject({ code: 'unauthorized', message: expect.stringMatching(/\(403\): Access denied/) });
  });

  it('pull requests: open or update, read, list by state; comments and verdicts', async () => {
    let open: unknown[] = [];
    const pr = (id: number, state: string) => ({
      id,
      title: `T${id}`,
      state,
      links: { html: { href: `https://bitbucket.org/acme/app/pull-requests/${id}` } },
      source: { branch: { name: 'feat' }, repository: { full_name: 'acme/app' } },
      destination: { branch: { name: 'main' }, repository: { full_name: 'acme/app' } },
      merge_commit: state === 'MERGED' ? { hash: SHA } : null,
      participants: [
        { user: { uuid: '{u1}', nickname: 'rev' }, approved: true, state: 'approved', participated_on: '2026-12-02' },
        { user: { uuid: '{u2}', nickname: 'idle' }, approved: false, state: null },
      ],
    });
    const s = scripted({
      [`GET ${R}/pullrequests`]: ({ url }) => [200, { values: url.searchParams.get('q') ? open : [pr(9, 'MERGED')] }],
      [`POST ${R}/pullrequests`]: () => [201, pr(5, 'OPEN')],
      [`PUT ${R}/pullrequests/5`]: () => [200, pr(5, 'OPEN')],
      [`GET ${R}/pullrequests/9`]: () => [200, pr(9, 'MERGED')],
      [`GET ${R}/pullrequests/7`]: () => [200, pr(7, 'DECLINED')],
      [`GET ${R}/pullrequests/9/comments`]: () => [
        200,
        {
          values: [
            {
              id: 3,
              content: { raw: 'nit' },
              user: { nickname: 'rev' },
              inline: { path: 'a.ts' },
              created_on: '2026-12-01',
            },
            { id: 4, content: { raw: 'gone' }, deleted: true, created_on: '2026-12-01' },
          ],
        },
      ],
    });
    const p = provider(s.fetchFn);
    const input = { repo: 'app', head: 'feat', base: 'main', title: 'T', body: 'B' };
    expect(await p.openPullRequest(input)).toMatchObject({ number: 5, state: 'open', head: 'feat', base: 'main' });
    expect(JSON.parse(String(s.calls.at(-1)!.body))).toMatchObject({
      source: { branch: { name: 'feat' } },
      destination: { branch: { name: 'main' } },
    });
    open = [pr(5, 'OPEN')];
    await p.openPullRequest(input);
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', path: `${R}/pullrequests/5` });
    // Another repo's request for the same branch names is left alone (VM-2413), also when that repo is gone.
    for (const repository of [{ full_name: 'mallory/app' }, null]) {
      open = [{ ...pr(6, 'OPEN'), source: { branch: { name: 'feat' }, repository } }];
      await p.openPullRequest(input);
      expect(s.calls.at(-1)).toMatchObject({ method: 'POST', path: `${R}/pullrequests` });
    }
    expect(await p.getPullRequest('app', 9)).toMatchObject({ state: 'merged', mergeSha: SHA });
    expect(await p.getPullRequest('app', 7)).toMatchObject({ state: 'closed', mergeSha: null });
    expect(await p.getPullRequest('app', 99)).toBeNull();
    await p.listPullRequests('app', { state: 'closed', limit: 99 });
    expect(s.calls.at(-1)!.path).toBe(
      `${R}/pullrequests?state=MERGED&state=DECLINED&state=SUPERSEDED&sort=-created_on&pagelen=50&page=1`,
    );
    const comments = await p.listComments('app', 9, { pullRequest: true });
    expect(comments.map((c) => [c.kind, c.author, c.body, c.path, c.state])).toEqual([
      ['comment', 'rev', 'nit', 'a.ts', null],
      ['review', 'rev', 'approved', null, 'APPROVED'],
    ]);
    // The verdict's id is stable across reads.
    expect((await p.listComments('app', 9, { pullRequest: true }))[1]!.id).toBe(comments[1]!.id);
    expect(await p.listComments('app', 9)).toEqual([]);
  });

  describe('branch restrictions and merges (VM-1161)', () => {
    const HEAD = 'h'.repeat(40);
    const BASE = 'b'.repeat(40);
    const json = (body: RequestInit['body']) => JSON.parse(String(body)) as Record<string, unknown>;

    it('protects with force, delete and push-by-the-account rules; idempotent, adds the account to a push rule', async () => {
      let rules: { id: number; kind: string; pattern: string; branch_match_kind: string; users?: unknown[] }[] = [];
      let next = 1;
      const s = scripted({
        'GET /user': () => [200, { uuid: '{me}', username: 'ann' }],
        [`GET ${R}/branch-restrictions`]: () => [200, { values: rules }],
        [`POST ${R}/branch-restrictions`]: ({ init }) => {
          const r = { id: next++, ...json(init.body) } as (typeof rules)[number];
          rules.push(r);
          return [201, r];
        },
        [`PUT ${R}/branch-restrictions/9`]: () => [200, {}],
      });
      const p = provider(s.fetchFn, { username: 'ann' });
      await p.protectBranches({ repo: 'app', branches: ['main', 'main', 'dev'] });
      expect(rules.map((r) => `${r.kind}:${r.pattern}`)).toEqual([
        'force:main',
        'delete:main',
        'push:main',
        'force:dev',
        'delete:dev',
        'push:dev',
      ]);
      expect(rules[2]).toMatchObject({ branch_match_kind: 'glob', users: [{ uuid: '{me}' }], groups: [] });
      const writes = () => s.calls.filter((c) => c.method !== 'GET').length;
      const before = writes();
      await p.protectBranches({ repo: 'app', branches: ['main', 'dev'] });
      expect(writes()).toBe(before);
      // An owner's push rule without the account: the account joins its users, the others stay.
      rules = [{ id: 9, kind: 'push', pattern: 'main', branch_match_kind: 'glob', users: [{ uuid: '{owner}' }] }];
      await p.protectBranches({ repo: 'app', branches: ['main'] });
      const put = s.calls.find((c) => c.method === 'PUT')!;
      expect(json(put.body)).toMatchObject({ users: [{ uuid: '{owner}' }, { uuid: '{me}' }], pattern: 'main' });
      expect(rules.filter((r) => r.pattern === 'main').map((r) => r.kind)).toEqual(['push', 'force', 'delete']);
    });

    it('an access token (no account) gets no push rule', async () => {
      const posted: string[] = [];
      const s = scripted({
        [`GET ${R}/branch-restrictions`]: () => [200, { values: [] }],
        [`POST ${R}/branch-restrictions`]: ({ init }) => (posted.push(String(json(init.body).kind)), [201, {}]),
      });
      await provider(s.fetchFn).protectBranches({ repo: 'app', branches: ['main'] });
      expect(posted).toEqual(['force', 'delete']);
      expect(s.calls.some((c) => c.path === '/user')).toBe(false);
    });

    const input = { repo: 'app', head: 'vibem/run-1', base: 'main', title: 'Merge run 1', deleteHead: true };
    const merging = (mergeBase: string | null, extra: Record<string, Handler> = {}, open: unknown[] = []) =>
      scripted({
        [`GET ${R}/refs/branches/vibem/run-1`]: () => [200, { target: { hash: HEAD } }],
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: BASE } }],
        [`GET ${R}/merge-base/${BASE}..${HEAD}`]: () => (mergeBase ? [200, { hash: mergeBase }] : [404]),
        [`GET ${R}/pullrequests`]: () => [200, { values: open }],
        [`POST ${R}/pullrequests`]: () => [201, { id: 12, title: 'Merge run 1', state: 'OPEN' }],
        [`POST ${R}/pullrequests/12/decline`]: () => [200, {}],
        [`GET ${R}/diffstat/${HEAD}..${BASE}`]: () => [
          200,
          { values: [{ new: { path: 'src/a.ts' } }, { old: { path: 'gone.md' }, new: null }] },
        ],
        [`GET ${R}`]: () => [200, { mainbranch: { name: 'main' } }],
        [`DELETE ${R}/refs/branches/vibem/run-1`]: () => [204],
        ...extra,
      });
    const own = { repository: { full_name: 'acme/app' } };
    const merges = (s: ReturnType<typeof scripted>) =>
      s.calls.filter((c) => c.path === `${R}/pullrequests/12/merge`).map((c) => json(c.body));

    it('fast-forwards through a pull request when base is an ancestor of head', async () => {
      const s = merging(BASE, {
        [`POST ${R}/pullrequests/12/merge`]: () => [200, { id: 12, title: 'T', state: 'MERGED' }],
      });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: HEAD });
      expect(json(s.calls.find((c) => c.path === `${R}/pullrequests`)!.body)).toMatchObject({
        source: { branch: { name: 'vibem/run-1' } },
        destination: { branch: { name: 'main' } },
      });
      expect(merges(s)).toEqual([
        { type: 'pullrequest', message: 'Merge run 1', close_source_branch: false, merge_strategy: 'fast_forward' },
      ]);
    });

    it('a merge commit when the histories diverged, or when the fast-forward is refused; an open pull request is reused', async () => {
      const MERGED = 'm'.repeat(40);
      let head = BASE;
      const after = {
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: head } }] as [number, unknown],
        [`POST ${R}/pullrequests/12/merge`]: ({ init }: { init: RequestInit }) => {
          if (json(init.body).merge_strategy === 'fast_forward')
            return [400, { type: 'error', error: { message: 'Fast-forward is not possible' } }] as [number, unknown];
          head = MERGED;
          return [200, { id: 12, state: 'MERGED', merge_commit: { hash: 'mmmmmmmmmmmm' } }] as [number, unknown];
        },
      };
      const diverged = merging('c'.repeat(40), after);
      expect(await provider(diverged.fetchFn).mergeBranch(input)).toEqual({ status: 'merged', sha: MERGED });
      expect(merges(diverged).map((m) => m.merge_strategy)).toEqual(['merge_commit']);
      head = BASE;
      const theirs = { id: 9, title: 'fork', state: 'OPEN', source: { repository: { full_name: 'mallory/app' } } };
      const moved = merging(BASE, after, [
        { ...theirs, destination: own }, // another repo's request for the same branch names (VM-2413)
        { id: 12, title: 'old', state: 'OPEN', source: own, destination: own },
      ]);
      expect(await provider(moved.fetchFn).mergeBranch(input)).toEqual({ status: 'merged', sha: MERGED });
      expect(merges(moved).map((m) => m.merge_strategy)).toEqual(['fast_forward', 'merge_commit']);
      expect(moved.calls.some((c) => c.method === 'POST' && c.path === `${R}/pullrequests`)).toBe(false);
    });

    it('noFastForward always writes a merge commit (VM-1367)', async () => {
      const MERGED = 'm'.repeat(40);
      let head = BASE;
      const s = merging(BASE, {
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: head } }],
        [`POST ${R}/pullrequests/12/merge`]: () => {
          head = MERGED;
          return [200, { id: 12, state: 'MERGED' }];
        },
      });
      expect(await provider(s.fetchFn).mergeBranch({ ...input, noFastForward: true })).toEqual({
        status: 'merged',
        sha: MERGED,
      });
      expect(merges(s).map((m) => m.merge_strategy)).toEqual(['merge_commit']);
    });

    it('a merge finished in the background is polled', async () => {
      let polls = 0;
      const s = merging(BASE, {
        [`POST ${R}/pullrequests/12/merge`]: () => [
          202,
          {},
          { location: `https://api.bitbucket.org/2.0${R}/pullrequests/12/merge/task-status/t1` },
        ],
        [`GET ${R}/pullrequests/12/merge/task-status/t1`]: () =>
          ++polls < 2 ? [200, { task_status: 'PENDING' }] : [200, { task_status: 'SUCCESS', merge_result: { id: 12 } }],
      });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({ status: 'fast_forward', sha: HEAD });
      expect(polls).toBe(2);
    });

    it('a conflict changes nothing: the pull request it opened is declined, the files of head listed', async () => {
      const s = merging('c'.repeat(40), {
        [`POST ${R}/pullrequests/12/merge`]: () => [409, { type: 'error', error: { message: 'Merge conflict' } }],
      });
      expect(await provider(s.fetchFn).mergeBranch(input)).toEqual({
        status: 'conflict',
        files: ['src/a.ts', 'gone.md'],
      });
      expect(s.calls.some((c) => c.path === `${R}/pullrequests/12/decline`)).toBe(true);
      expect(s.calls.some((c) => c.method === 'DELETE' || c.method === 'PUT')).toBe(false);
      // An owner's open pull request is left open.
      const theirs = merging(
        'c'.repeat(40),
        {
          [`POST ${R}/pullrequests/12/merge`]: () => [
            400,
            { type: 'error', error: { message: 'There are conflicts' } },
          ],
        },
        [{ id: 12, title: 'theirs', state: 'OPEN', source: own, destination: own }],
      );
      expect((await provider(theirs.fetchFn).mergeBranch(input)).status).toBe('conflict');
      expect(theirs.calls.some((c) => c.path.endsWith('/decline'))).toBe(false);
      const refused = merging('c'.repeat(40), {
        [`POST ${R}/pullrequests/12/merge`]: () => [400, { type: 'error', error: { message: 'Not allowed' } }],
      });
      expect(await provider(refused.fetchFn).mergeBranch(input)).toEqual({
        status: 'refused',
        message: 'Bitbucket refused to merge vibem/run-1 into main (400): Not allowed',
      });
      expect(refused.calls.some((c) => c.path.endsWith('/decline'))).toBe(true);
    });

    it('head contained in base → up_to_date; a missing head is missing; a missing base is created at head', async () => {
      const contained = merging(HEAD);
      expect(await provider(contained.fetchFn).mergeBranch(input)).toEqual({ status: 'up_to_date' });
      expect(contained.calls.some((c) => c.method === 'POST')).toBe(false);
      let mainbranch = 'vibem/run-1'; // the first branch pushed to an empty repo (VM-3177)
      const s = merging(null, {
        [`GET ${R}`]: () => [200, { mainbranch: { name: mainbranch } }],
        [`PUT ${R}`]: ({ init }) => {
          mainbranch = (json(init.body).mainbranch as { name: string }).name;
          return [200, {}];
        },
        [`GET ${R}/refs/branches/main`]: () => [404],
        [`POST ${R}/refs/branches`]: () => [201, {}],
        [`DELETE ${R}/refs/branches/vibem/run-1`]: () => [204],
      });
      const p = provider(s.fetchFn);
      expect(await p.mergeBranch(input)).toEqual({ status: 'fast_forward', sha: HEAD });
      expect(json(s.calls.find((c) => c.method === 'POST')!.body)).toEqual({ name: 'main', target: { hash: HEAD } });
      expect(mainbranch).toBe('main');
      expect(s.calls.at(-1)!.method).toBe('DELETE');
      expect(await p.mergeBranch({ ...input, head: 'gone' })).toMatchObject({ status: 'missing' });
    });

    it('with sha merges the tested commit through a temporary branch; recentCommits lists the branch (VM-1438)', async () => {
      const TESTED = '3'.repeat(40);
      const FOREIGN = '4'.repeat(40);
      const TEMP = `vibem-merge-${TESTED.slice(0, 12)}`;
      let temp = false;
      const s = merging(BASE, {
        [`GET ${R}/refs/branches/vibem/run-1`]: () => [200, { target: { hash: 'tip9' } }],
        [`GET ${R}/refs/branches/${TEMP}`]: () => (temp ? [200, { target: { hash: TESTED } }] : [404]),
        [`GET ${R}/commit/${TESTED.slice(0, 12)}`]: () => [200, { hash: TESTED }],
        [`POST ${R}/refs/branches`]: () => {
          temp = true;
          return [201, {}];
        },
        [`DELETE ${R}/refs/branches/${TEMP}`]: () => {
          const had = temp;
          temp = false;
          return had ? [204] : [404];
        },
        [`DELETE ${R}/refs/branches/vibem/run-1`]: () => [204],
        [`GET ${R}/merge-base/${BASE}..${TESTED}`]: () => [200, { hash: BASE }],
        // VM-1788: the tested commit is on the branch (it is its merge base with the tip); FOREIGN is not.
        [`GET ${R}/merge-base/${TESTED}..tip9`]: () => [200, { hash: TESTED }],
        [`GET ${R}/commit/${FOREIGN}`]: () => [200, { hash: FOREIGN }],
        [`GET ${R}/merge-base/${FOREIGN}..tip9`]: () => [200, { hash: BASE }],
        [`POST ${R}/pullrequests/12/merge`]: () => [200, { id: 12, title: 'T', state: 'MERGED' }],
        [`GET ${R}/commits/vibem/run-1`]: () => [200, { values: [{ hash: 'tip9' }, { hash: TESTED }] }],
      });
      const bb = provider(s.fetchFn);
      expect(bb.capabilities.mergeCommit).toBe(true);
      expect(await bb.mergeBranch({ ...input, sha: TESTED.slice(0, 12) })).toEqual({
        status: 'fast_forward',
        sha: TESTED,
      });
      expect(json(s.calls.find((c) => c.method === 'POST' && c.path === `${R}/refs/branches`)!.body)).toEqual({
        name: TEMP,
        target: { hash: TESTED },
      });
      expect(json(s.calls.find((c) => c.path === `${R}/pullrequests`)!.body)).toMatchObject({
        source: { branch: { name: TEMP } },
        destination: { branch: { name: 'main' } },
      });
      expect(merges(s)).toEqual([
        expect.objectContaining({ close_source_branch: false, merge_strategy: 'fast_forward' }),
      ]);
      // The temporary branch is gone again; the run's branch is deleted as asked.
      expect(temp).toBe(false);
      expect(s.calls.some((c) => c.method === 'DELETE' && c.path === `${R}/refs/branches/vibem/run-1`)).toBe(true);
      // An unknown commit is missing, nothing is created.
      const before = s.calls.length;
      expect(await bb.mergeBranch({ ...input, sha: 'f'.repeat(40) })).toEqual({
        status: 'missing',
        message: `commit ${'f'.repeat(40)} not found in app`,
      });
      expect(s.calls.slice(before).some((c) => c.method !== 'GET')).toBe(false);
      // VM-1788: a commit that is not on the branch (another branch's) is refused, nothing is created.
      expect(await bb.mergeBranch({ ...input, sha: FOREIGN })).toEqual({
        status: 'missing',
        message: `commit ${FOREIGN} is not on branch vibem/run-1 of app: only a commit of the branch is merged`,
      });
      expect(s.calls.slice(before).some((c) => c.method !== 'GET')).toBe(false);

      expect(await bb.recentCommits('app', 'vibem/run-1', 50)).toEqual(['tip9', TESTED]);
      expect(s.calls.at(-1)!.path).toBe(`${R}/commits/vibem/run-1?pagelen=50`);
      expect(await bb.recentCommits('app', 'gone', 50)).toBeNull();
    });

    it('deleteMergedBranch keeps a branch with commits of its own', async () => {
      let mergeBase = 'c'.repeat(40);
      const s = scripted({
        [`GET ${R}/refs/branches/old`]: () => [200, { target: { hash: HEAD } }],
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: BASE } }],
        [`GET ${R}/merge-base/${BASE}..${HEAD}`]: () => [200, { hash: mergeBase }],
        [`GET ${R}`]: () => [200, { mainbranch: { name: 'main' } }],
        [`DELETE ${R}/refs/branches/old`]: () => [204],
      });
      const p = provider(s.fetchFn);
      expect(await p.deleteMergedBranch({ repo: 'app', branch: 'old', base: 'main' })).toBe('not_merged');
      mergeBase = HEAD;
      expect(await p.deleteMergedBranch({ repo: 'app', branch: 'old', base: 'main' })).toBe('deleted');
      expect(await p.deleteMergedBranch({ repo: 'app', branch: 'nope', base: 'main' })).toBe('missing');
      expect(await p.deleteMergedBranch({ repo: 'app', branch: 'old', base: 'nope' })).toBe('missing');
    });
  });

  describe('tags and CI checks for pipeline git steps (VM-1367)', () => {
    const TAGGED = 't'.repeat(40);
    const json = (body: RequestInit['body']) => JSON.parse(String(body)) as Record<string, unknown>;
    const repo = (extra: Record<string, Handler> = {}) =>
      scripted({
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: SHA } }],
        [`GET ${R}/refs/tags/v1.0.0`]: () => [200, { name: 'v1.0.0', target: { hash: TAGGED } }],
        [`GET ${R}/commit/abc1234`]: () => [200, { hash: 'abc1234'.padEnd(40, '0') }],
        ...extra,
      });

    it('tagSha reads the commit; createTag never moves a tag and resolves branches, tags and hashes', async () => {
      let created: Record<string, unknown> | null = null;
      const s = repo({
        [`POST ${R}/refs/tags`]: ({ init }) => {
          created = json(init.body);
          return [201, { name: created.name }];
        },
      });
      const bb = provider(s.fetchFn);
      expect(await bb.tagSha('app', 'v1.0.0')).toBe(TAGGED);
      expect(await bb.tagSha('app', 'v9')).toBeNull();
      expect(await bb.createTag({ repo: 'app', name: 'v1.0.0', ref: 'main' })).toEqual({
        status: 'exists',
        sha: TAGGED,
      });
      expect(s.calls.some((c) => c.method === 'POST')).toBe(false);
      expect(await bb.createTag({ repo: 'app', name: 'v1.1.0', ref: 'main', message: 'Release 1.1.0' })).toEqual({
        status: 'created',
        sha: SHA,
      });
      expect(created).toEqual({ name: 'v1.1.0', target: { hash: SHA }, message: 'Release 1.1.0' });
      expect(await bb.createTag({ repo: 'app', name: 'v1.2.0', ref: 'abc1234' })).toEqual({
        status: 'created',
        sha: 'abc1234'.padEnd(40, '0'),
      });
      expect(created).toEqual({ name: 'v1.2.0', target: { hash: 'abc1234'.padEnd(40, '0') } });
      expect(await bb.createTag({ repo: 'app', name: 'v2', ref: 'nope' })).toEqual({
        status: 'missing',
        message: 'ref nope not found in app',
      });
    });

    it('a refused tag names Bitbucket’s message; one created meanwhile is `exists`', async () => {
      let exists = false;
      const s = scripted({
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: SHA } }],
        [`GET ${R}/refs/tags/v3`]: () => (exists ? [200, { target: { hash: SHA } }] : [404]),
        [`POST ${R}/refs/tags`]: () => [400, { type: 'error', error: { message: 'tag rejected by a rule' } }],
      });
      await expect(provider(s.fetchFn).createTag({ repo: 'app', name: 'v3', ref: 'main' })).rejects.toThrow(
        /Bitbucket refused the tag v3.*tag rejected by a rule/,
      );
      const raced = scripted({
        [`GET ${R}/refs/branches/main`]: () => [200, { target: { hash: SHA } }],
        [`GET ${R}/refs/tags/v3`]: () => (exists ? [200, { target: { hash: SHA } }] : [404]),
        [`POST ${R}/refs/tags`]: () => {
          exists = true;
          return [400, { type: 'error', error: { message: 'tag "v3" already exists' } }];
        },
      });
      expect(await provider(raced.fetchFn).createTag({ repo: 'app', name: 'v3', ref: 'main' })).toEqual({
        status: 'exists',
        sha: SHA,
      });
    });

    it('commitChecks: the build statuses of the commit a ref names; null for an unknown ref', async () => {
      const s = repo({
        [`GET ${R}/commit/${TAGGED}/statuses`]: () => [
          200,
          {
            values: [
              { key: 'p1', name: 'Pipeline #7', state: 'SUCCESSFUL', url: 'https://bb.example/p/7', description: 'ok' },
              { key: 'lint', state: 'FAILED', url: null, description: 'eslint' },
              { key: 'e2e', name: 'e2e', state: 'INPROGRESS' },
              { key: 'old', name: 'old', state: 'STOPPED' },
            ],
          },
        ],
      });
      expect(await provider(s.fetchFn).commitChecks('app', 'v1.0.0')).toEqual({
        sha: TAGGED,
        checks: [
          { name: 'Pipeline #7', state: 'success', url: 'https://bb.example/p/7', description: 'ok' },
          { name: 'lint', state: 'failure', url: null, description: 'eslint' },
          { name: 'e2e', state: 'pending', url: null, description: '' },
          { name: 'old', state: 'pending', url: null, description: '' },
        ],
      });
      expect(await provider(s.fetchFn).commitChecks('app', 'nope')).toBeNull();
    });

    it('commitChecks fails when more statuses exist than were read; exactly 1000 are all (VM-2904)', async () => {
      const read = (n: number, opts?: { partial: boolean }) => {
        const all = Array.from({ length: n }, (_, i) => ({
          key: `ci/${i}`,
          state: i < 1000 ? 'SUCCESSFUL' : 'FAILED',
        }));
        const path = `${R}/commit/${TAGGED}/statuses`;
        const s = repo({
          [`GET ${path}`]: ({ url }) => {
            const page = Number(url.searchParams.get('page') ?? 1);
            const next = `https://api.bitbucket.org/2.0${path}?pagelen=100&page=${page + 1}`;
            return [200, { values: all.slice((page - 1) * 100, page * 100), ...(page * 100 < n ? { next } : {}) }];
          },
        });
        return provider(s.fetchFn).commitChecks('app', 'v1.0.0', opts);
      };
      await expect(read(1001)).rejects.toThrow('v1.0.0 has more build statuses on Bitbucket than the 1000 read');
      expect((await read(1000))?.checks).toHaveLength(1000);
      expect((await read(1001, { partial: true }))?.sha).toBe(TAGGED);
    });
  });

  it('ensureWebhook creates one hook per URL with the secret and events, else updates it (VM-1162)', async () => {
    let hooks: { uuid: string; url: string }[] = [];
    const s = scripted({
      [`GET ${R}/hooks`]: () => [200, { values: hooks }],
      [`POST ${R}/hooks`]: () => [201, {}],
      [`PUT ${R}/hooks/%7Bh1%7D`]: () => [200, {}],
    });
    const p = provider(s.fetchFn);
    const input = {
      repo: 'app',
      url: 'https://vm.example.com/api/v1/webhooks/bitbucket/shop',
      secret: 'x',
      events: ['repo:push'],
    };
    expect(await p.ensureWebhook(input)).toEqual({ status: 'created', events: ['repo:push'] });
    expect(JSON.parse(String(s.calls.at(-1)!.body))).toEqual({
      description: 'VibeMachine',
      url: input.url,
      active: true,
      secret: 'x',
      events: ['repo:push'],
    });
    hooks = [
      { uuid: '{h0}', url: 'https://elsewhere.example.com/hook' },
      { uuid: '{h1}', url: input.url },
    ];
    expect(await p.ensureWebhook(input)).toEqual({ status: 'updated', events: ['repo:push'] });
    expect(s.calls.at(-1)).toMatchObject({ method: 'PUT', path: `${R}/hooks/%7Bh1%7D` });
    const refused = scripted({
      [`GET ${R}/hooks`]: () => [200, { values: [] }],
      [`POST ${R}/hooks`]: () => [400, { type: 'error', error: { message: 'Invalid URL' } }],
    });
    await expect(provider(refused.fetchFn).ensureWebhook(input)).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringMatching(/Invalid URL/),
    });
  });

  it('mints no per-run tokens and never sends a request without a token', async () => {
    const p = provider(scripted({}).fetchFn);
    await expect(p.issueScopedToken()).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(p.revokeScopedTokens()).resolves.toBeUndefined();
    const none = new BitbucketProvider({ workspace: 'acme', token: () => undefined, fetch: scripted({}).fetchFn });
    await expect(none.getRepo('app')).rejects.toMatchObject({ code: 'not_configured' });
  });
});
