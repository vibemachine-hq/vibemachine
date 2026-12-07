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
    expect(st.degraded?.join(' ')).toMatch(/VM-1161/);
    expect(s.calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
    await provider(s.fetchFn, { username: 'ann' }).check();
    expect(s.calls[1]!.auth).toBe(`Basic ${Buffer.from(`ann:${TOKEN}`).toString('base64')}`);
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
      source: { branch: { name: 'feat' } },
      destination: { branch: { name: 'main' } },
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
    expect(await p.getPullRequest('app', 9)).toMatchObject({ state: 'merged', mergeSha: SHA });
    expect(await p.getPullRequest('app', 7)).toMatchObject({ state: 'closed', mergeSha: null });
    expect(await p.getPullRequest('app', 99)).toBeNull();
    await p.listPullRequests('app', { state: 'closed', limit: 99 });
    expect(s.calls.at(-1)!.path).toBe(
      `${R}/pullrequests?state=MERGED&state=DECLINED&state=SUPERSEDED&sort=-created_on&pagelen=50`,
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

  it('mints no per-run tokens and never sends a request without a token', async () => {
    const p = provider(scripted({}).fetchFn);
    await expect(p.issueScopedToken()).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(p.revokeScopedTokens()).resolves.toBeUndefined();
    const none = new BitbucketProvider({ workspace: 'acme', token: () => undefined, fetch: scripted({}).fetchFn });
    await expect(none.getRepo('app')).rejects.toMatchObject({ code: 'not_configured' });
  });
});
