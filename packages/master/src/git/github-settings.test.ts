// GitHub repository settings (VM-3118) against a scripted API: what is refused never stops the rest.
import { expect, it } from 'vitest';
import type { FetchLike } from './fetch.js';
import { GitHubProvider } from './github.js';

type Repo = Record<string, unknown>;
const start = (): Repo => ({
  name: 'app',
  description: null,
  homepage: '',
  topics: ['b', 'a'],
  private: true,
  visibility: 'private',
  has_issues: true,
  has_wiki: false,
  has_discussions: false,
  allow_merge_commit: true,
  allow_squash_merge: true,
  allow_rebase_merge: false,
  delete_branch_on_merge: false,
});

/** A repo whose PATCH changes nothing when `refuse` names a reason, and keeps the value of `ignored` fields. */
function github(opts: { refuse?: (body: Repo) => [number, string] | null; ignored?: string[]; repo?: Repo } = {}) {
  const repo = opts.repo ?? start();
  const writes: [string, Repo][] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === '/user') return answer(200, { login: 'octo' });
    if (init.method === 'GET') return path === '/repos/octo/app' ? answer(200, repo) : answer(404, {});
    const body = JSON.parse(init.body as string) as Repo;
    writes.push([`${init.method} ${path}`, body]);
    const no = opts.refuse?.(body);
    if (no) return answer(no[0], { message: no[1] });
    if (path.endsWith('/topics')) return answer(200, { names: (repo.topics = body.names) });
    for (const [k, v] of Object.entries(body)) if (!opts.ignored?.includes(k)) repo[k] = v;
    return answer(200, repo);
  };
  return { repo, writes, git: new GitHubProvider({ token: () => 'ghp_fake', fetch }) };
}

it('reads every setting; one GitHub does not show is unreadable, a missing repo is null', async () => {
  const shown = start();
  delete shown.allow_squash_merge;
  const states = (await github({ repo: shown }).git.repoSettings('app'))!;
  const of = (k: string) => states.find((s) => s.setting === k)!;
  expect(states).toHaveLength(11);
  expect(of('description')).toMatchObject({ state: 'ok', value: '' });
  expect(of('topics').value).toEqual(['a', 'b']);
  expect(of('visibility').value).toBe('private');
  expect(of('squash_merge')).toMatchObject({ state: 'unreadable', value: null });
  expect(await github().git.repoSettings('gone')).toBeNull();
});

it('sends only the named settings, in one request plus the topics', async () => {
  const t = github();
  expect(await t.git.changeRepoSettings('app', { description: 'Shop', issues: false, topics: ['x'] })).toEqual([]);
  expect(t.writes).toEqual([
    ['PATCH /repos/octo/app', { description: 'Shop', has_issues: false }],
    ['PUT /repos/octo/app/topics', { names: ['x'] }],
  ]);
});

it('a refused setting is found and named, the others are applied', async () => {
  const t = github({ refuse: (b) => ('has_wiki' in b ? [422, 'Upgrade to GitHub Pro'] : null) });
  const failed = await t.git.changeRepoSettings('app', { description: 'Shop', wiki: true, discussions: true });
  expect(failed).toEqual([
    { setting: 'wiki', outcome: 'refused', reason: expect.stringContaining('Upgrade to GitHub Pro') as string },
  ]);
  expect(t.repo).toMatchObject({ description: 'Shop', has_wiki: false, has_discussions: true });
});

it('a 200 that kept the old value is a refusal, not applied', async () => {
  const t = github({ ignored: ['has_discussions'] });
  expect(await t.git.changeRepoSettings('app', { discussions: true, issues: false })).toMatchObject([
    { setting: 'discussions', outcome: 'refused' },
  ]);
});

it('changes visibility first and, one by one, switches merge methods on before off', async () => {
  const t = github({
    refuse: (b) => (Object.keys(b).length > 1 || b.visibility ? [403, 'not allowed here'] : null),
  });
  const failed = await t.git.changeRepoSettings('app', {
    merge_commit: false,
    squash_merge: false,
    rebase_merge: true,
    visibility: 'public',
  });
  expect(failed.map((f) => f.setting)).toEqual(['visibility']);
  expect(t.writes.map(([, b]) => Object.keys(b).join())).toEqual([
    'visibility',
    'allow_rebase_merge,allow_merge_commit,allow_squash_merge',
    'allow_rebase_merge',
    'allow_merge_commit',
    'allow_squash_merge',
  ]);
});

it('after an answer that is no answer the rest is not tried', async () => {
  const t = github({ refuse: () => [502, 'bad gateway'] });
  const failed = await t.git.changeRepoSettings('app', { visibility: 'public', description: 'x', topics: [] });
  expect(failed.map((f) => [f.setting, f.outcome])).toEqual([
    ['visibility', 'failed'],
    ['description', 'failed'],
    ['topics', 'failed'],
  ]);
  expect(failed[1]!.reason).toMatch(/^not tried: /);
  expect(t.writes).toHaveLength(1);
});
