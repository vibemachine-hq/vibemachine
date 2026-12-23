// commitChecks of the Gitea/Forgejo provider reads every commit status or fails (VM-2892): no checks count as green.
import type { PipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { stepContext } from '../../test/pipeline-step-context.js';
import { GitTarget } from '../pipelines/targets/git.js';
import { GiteaProvider } from './gitea.js';

const SHA = 'a'.repeat(40);
type Status = { context: string; status: string };
const statuses = (n: number, red?: number): Status[] =>
  Array.from({ length: n }, (_, i) => ({ context: `ci/${i}`, status: i === red ? 'failure' : 'success' }));

/** A Gitea with one commit, paging as 1.22 does: `total_count` is the page's length, an empty page has no header. */
function gitea(
  list: () => Status[],
  o: { max?: number; header?: boolean; total?: number; status?: number; onPage?: (page: number) => void } = {},
) {
  const pages: number[] = [];
  const git = new GiteaProvider({
    url: 'https://gitea.example.com',
    owner: 'acme',
    token: () => 't',
    fetch: async (url) => {
      const u = new URL(url);
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status, headers });
      if (u.pathname.endsWith('/commits')) return json(200, [{ sha: SHA }]);
      if (!u.pathname.endsWith(`/commits/${SHA}/status`)) return json(200, { login: 'acme', username: 'acme' });
      if (o.status) return json(o.status, { message: 'no' });
      const page = Number(u.searchParams.get('page') ?? 1);
      const per = Math.min(Number(u.searchParams.get('limit') ?? 30), o.max ?? 50);
      const all = list();
      const got = all.slice((page - 1) * per, page * per);
      pages.push(page);
      o.onPage?.(page);
      const count = String(o.total ?? all.length);
      return json(
        200,
        { statuses: got.length ? got : null, total_count: got.length },
        got.length && o.header !== false ? { 'x-total-count': count } : {},
      );
    },
  });
  const target = new GitTarget({
    resolve: async () => ({ integration: 'gitea', repo: 'app', label: 'workspace', git, scrub: (x) => x }),
  });
  const step = { name: 'ci', target: { git: { action: 'check_ci', ref: 'develop' } } } as unknown as PipelineStep;
  return { git, pages, checkCi: () => target.run(stepContext(step)) };
}

describe('Gitea commitChecks reads every status or fails (VM-2892)', () => {
  it.each([
    ['50 per page', {}],
    ['a server that caps pages at 20', { max: 20 }],
    ['no x-total-count header', { header: false }],
  ])('a failed status on the last page fails check_ci: %s', async (_name, o) => {
    const red = await gitea(() => statuses(60, 59), o).checkCi();
    expect(red).toMatchObject({ exit_code: 1, error: expect.stringContaining('ci/59') });
    expect(await gitea(() => statuses(60), o).checkCi()).toMatchObject({ exit_code: 0 });
  });

  it('no statuses are no checks', async () => {
    expect(await gitea(() => []).git.commitChecks('app', 'develop')).toEqual({ sha: SHA, checks: [] });
  });

  it('a status reported again while the pages are read is not missed', async () => {
    let list = statuses(60);
    let moved = false;
    const g = gitea(() => list, {
      onPage: () => {
        if (moved) return;
        moved = true;
        list = [{ context: 'ci/59', status: 'failure' }, ...list.slice(0, 59)];
      },
    });
    expect(await g.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('ci/59') });
    expect(g.pages).toEqual([1, 2, 3, 1, 2]);
  });

  it('a list that stays short, is too long or is refused fails; partial takes what there is', async () => {
    const short = gitea(() => statuses(10), { total: 11 });
    expect(await short.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('not all were read') });
    expect((await short.git.commitChecks('app', 'develop', { partial: true }))?.checks).toHaveLength(10);
    const long = gitea(() => statuses(2001));
    expect(await long.checkCi()).toMatchObject({ exit_code: 1, error: expect.stringContaining('not all were read') });
    expect(long.pages).toHaveLength(40);
    for (const status of [403, 404]) {
      const refused = gitea(() => [], { status });
      expect(await refused.checkCi()).toMatchObject({ exit_code: 1 });
      expect(await refused.git.commitChecks('app', 'develop', { partial: true })).toEqual({ sha: SHA, checks: [] });
    }
  });
});
