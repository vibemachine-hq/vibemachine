// VM-2222: the pipeline step `check_ci` guards merges and releases: every check of the commit must be green. On GitHub
// the provider drops the check runs (the GitHub Actions jobs) without a word when it may not read them (403), and reads
// only the first 100 of a commit. "None reported" counts as green, so the step succeeds on a commit whose CI failed.
// Expected: SPEC §17.45.2 `check_ci`: "every check of the commit `ref` names (GitHub check runs and commit statuses …) is
// green, else the step fails". A list that was refused or cut does not say so.
import { expect, it } from 'vitest';
import type { PipelineStep } from '../../../../packages/shared/src/index.js';
import type { FetchLike } from '../../../../packages/master/src/git/fetch.js';
import { GitHubProvider } from '../../../../packages/master/src/git/github.js';
import { GitTarget } from '../../../../packages/master/src/pipelines/targets/git.js';
import { stepContext } from '../../../../packages/master/test/pipeline-step-context.js';

const SHA = 'd'.repeat(40);
const run = (id: number, name: string, conclusion: string) => ({ id, name, status: 'completed', conclusion });

/** GitHub with one commit on `develop`: its check runs (null = the token may not read them) and no commit statuses. */
async function checkCi(checkRuns: ReturnType<typeof run>[] | null) {
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const p = u.pathname.replace('/repos/octo/app', '');
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (p === '/users/octo') return json(200, { login: 'octo', type: 'Organization' });
    if (p === '/commits/develop') return json(200, { sha: SHA });
    if (p === `/commits/${SHA}/status`) return json(200, { state: 'pending', statuses: [], total_count: 0 });
    if (p === `/commits/${SHA}/check-runs`) {
      if (!checkRuns) return json(403, { message: 'Resource not accessible by integration' });
      const per = Number(u.searchParams.get('per_page') ?? 30);
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, { total_count: checkRuns.length, check_runs: checkRuns.slice((page - 1) * per, page * per) });
    }
    return json(404, { message: `unexpected ${p}` });
  };
  const git = new GitHubProvider({ owner: 'octo', token: () => 't', fetch });
  const target = new GitTarget({
    resolve: async () => ({ integration: 'github', repo: 'app', label: 'workspace', git, scrub: (t) => t }),
  });
  const step = { name: 'ci', target: { git: { action: 'check_ci', ref: 'develop' } } } as unknown as PipelineStep;
  const r = await target.run(stepContext(step));
  return { exit_code: r.exit_code, error: r.error };
}

const green = (n: number) => Array.from({ length: n }, (_, i) => run(i + 1, `test (${i + 1})`, 'success'));

it('control: a failed check run fails the step; a commit with green ones passes', async () => {
  expect(await checkCi([run(1, 'gate', 'failure')])).toMatchObject({
    exit_code: 1,
    error: expect.stringContaining('failing: gate'),
  });
  expect(await checkCi([run(1, 'gate', 'success')])).toEqual({ exit_code: 0, error: undefined });
});

it('check runs the token may not read do not count as green', async () => {
  expect((await checkCi(null)).exit_code).toBe(1);
});

it('a failed check run after the first 100 of the commit fails the step', async () => {
  expect((await checkCi([...green(100), run(101, 'gate', 'failure')])).exit_code).toBe(1);
});
