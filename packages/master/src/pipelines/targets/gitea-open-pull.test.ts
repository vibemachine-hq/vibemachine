// VM-2443: a pull request for the two branches of a merge step is open already, behind more than one page of younger
// ones. Gitea refuses a new one; the step merges the open one and never ends green without a merge.
import { expect, it } from 'vitest';
import type { PipelineStep } from '@vibem/shared';
import type { FetchLike } from '../../git/fetch.js';
import { GiteaProvider } from '../../git/gitea.js';
import { GitTarget } from './git.js';
import { stepContext } from '../../../test/pipeline-step-context.js';

const R = '/api/v1/repos/acme/app';

/** Gitea with `main` one commit behind `develop`, the open pull request #1 for them and `newer` younger open ones. */
function gitea(newer: number) {
  const heads: Record<string, string> = { main: 'a'.repeat(40), develop: 'd'.repeat(40) };
  const pull = (number: number, head: string) => ({
    number,
    state: 'open',
    head: { ref: head, repo: { full_name: 'acme/app' } },
    base: { ref: 'main', repo: { full_name: 'acme/app' } },
  });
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
    if (branch)
      return heads[branch] ? json(200, { commit: { id: heads[branch] } }) : json(404, { message: 'not found' });
    if (p === `${R}/pulls` && method === 'POST')
      return json(409, { message: 'pull request already exists for these targets [id: 1, issue_id: 1]' });
    if (p === `${R}/pulls`) {
      const limit = Number(u.searchParams.get('limit') ?? 30);
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, open.slice((page - 1) * limit, page * limit));
    }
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
  const step = {
    name: 'promote',
    target: { git: { action: 'merge', from: 'develop', into: 'main', fast_forward: true } },
  };
  const r = await target.run(stepContext(step as unknown as PipelineStep));
  // Whatever the step says, a success must mean that `main` contains `develop`.
  return { succeeded: r.exit_code === 0, merged: heads.main === heads.develop };
}

it('merges the open pull request of the two branches, also behind 50 younger ones', async () => {
  expect(await promote(10)).toEqual({ succeeded: true, merged: true });
  expect(await promote(50)).toEqual({ succeeded: true, merged: true });
});

it('one that is not found at all fails the step', async () => {
  expect(await promote(600)).toEqual({ succeeded: false, merged: false });
});
