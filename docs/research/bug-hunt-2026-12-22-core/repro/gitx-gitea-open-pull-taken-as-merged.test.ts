// VM-2222: GiteaProvider.mergeBranch opens a pull request to merge. When one is open already for the two branches, Gitea
// refuses the new one ("already exists") and the provider looks for it in ONE page of 50 open pull requests. An older
// one is not on that page, and the method then answers `up_to_date`: "the base contains the head already". Nothing was
// merged, but a pipeline's merge step succeeds and the steps after it release the old commit.
// Expected: the comment in mergeBranch ("a pull request for them is already open": it is merged) and SPEC §17.45.2 /
// GitTarget: `merged=false` with success only when `into` already contains `from`.
import { expect, it } from 'vitest';
import type { PipelineStep } from '../../../../packages/shared/src/index.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GiteaProvider } from '../../../../packages/master/src/git/gitea.js';
import { GitTarget } from '../../../../packages/master/src/pipelines/targets/git.js';
import { stepContext } from '../../../../packages/master/test/pipeline-step-context.js';

const R = '/api/v1/repos/acme/app';

/** Gitea with `main` one commit behind `develop`, the open pull request #1 for them and `newer` younger open ones. */
function gitea(newer: number) {
  const heads: Record<string, string> = { main: 'a'.repeat(40), develop: 'd'.repeat(40) };
  const pull = (number: number, head: string) => ({ number, state: 'open', head: { ref: head }, base: { ref: 'main' } });
  const open = [
    ...Array.from({ length: newer }, (_, i) => pull(newer + 1 - i, `renovate/dep-${newer + 1 - i}`)),
    pull(1, 'develop'),
  ]; // newest first, Gitea's default order
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const p = u.pathname;
    const method = init.method ?? 'GET';
    const json = (status: number, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (p === '/api/v1/orgs/acme') return json(200, { username: 'acme' });
    const branch = /\/branches\/(.+)$/.exec(p)?.[1];
    if (branch) return heads[branch] ? json(200, { commit: { id: heads[branch] } }) : json(404, { message: 'not found' });
    if (p === `${R}/pulls` && method === 'POST')
      return json(409, { message: 'pull request already exists for these targets [id: 1, issue_id: 1]' });
    if (p === `${R}/pulls`) {
      const limit = Number(u.searchParams.get('limit') ?? 30);
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, open.slice((page - 1) * limit, page * limit));
    }
    if (p === `${R}/pulls/main/develop`) return json(200, pull(1, 'develop'));
    if (p === `${R}/pulls/1/commits`) return json(200, [{ sha: heads.develop }]);
    if (p === `${R}/compare/develop...main`) return json(200, { total_commits: 0, commits: [] });
    if (p === `${R}/compare/main...develop`) return json(200, { total_commits: 1, commits: [{ sha: heads.develop }] });
    if (p === `${R}/pulls/1/merge`) {
      heads.main = heads.develop!;
      return json(200);
    }
    return json(404, { message: `unexpected ${method} ${p}` });
  };
  const git = new GiteaProvider({ url: 'https://gitea.example.com', owner: 'acme', token: () => 't', fetch });
  return { git, heads };
}

async function promote(newer: number) {
  const { git, heads } = gitea(newer);
  const target = new GitTarget({
    resolve: async () => ({ integration: 'gitea', repo: 'app', label: 'workspace', git, scrub: (t) => t }),
  });
  const step = { name: 'promote', target: { git: { action: 'merge', from: 'develop', into: 'main', fast_forward: true } } };
  const r = await target.run(stepContext(step as unknown as PipelineStep));
  // Whatever the step says, a success must mean that `main` contains `develop`.
  return { succeeded: r.exit_code === 0, merged: heads.main === heads.develop };
}

it('control: the open pull request of the two branches is on the first page and gets merged', async () => {
  expect(await promote(10)).toEqual({ succeeded: true, merged: true });
});

it('with 50 younger open pull requests the merge step does not succeed without merging', async () => {
  const r = await promote(50);
  expect(r.succeeded && !r.merged, JSON.stringify(r)).toBe(false);
});
