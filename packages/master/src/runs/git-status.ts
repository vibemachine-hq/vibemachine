/**
 * The run branch state of a run (task VM-944): the pushed tip per repo (`Run.pushed`, recorded at each push of the
 * run's own branch) and `GET /runs/:id/git` — the local commits read from the running session by its node, or the
 * recorded post-run git of an ended run.
 */
import type { Run, RunCommit, RunGitStatus, RunGitStatusRepo, RunPushedTip } from '@vibem/shared';

type Pushed = Record<string, RunPushedTip>;

/**
 * The run's pushed tips with `tip` for `repo`: replaces an older tip, never a newer one (`at`), so an out-of-order
 * report cannot move the card back.
 */
export function withPushedTip(prev: Run['pushed'], repo: string, tip: RunPushedTip): Pushed {
  const old = prev?.[repo];
  if (old && old.sha === tip.sha && old.branch === tip.branch) return { ...prev };
  if (old && old.at > tip.at) return { ...prev };
  return { ...prev, [repo]: tip };
}

/**
 * The tips a node's `run.exit` pushed (post-run git): each repo in `branches` got its newest commit pushed (the node's
 * commit list is newest first per repo).
 */
export function pushedAfterExit(
  prev: Run['pushed'],
  branches: Readonly<Record<string, string>>,
  commits: readonly RunCommit[],
  at: string,
): Pushed {
  let out: Pushed = { ...prev };
  for (const [repo, branch] of Object.entries(branches)) {
    const sha = commits.find((c) => c.repo === repo)?.sha;
    if (sha) out = withPushedTip(out, repo, { branch, sha, at, by: 'node' });
  }
  return out;
}

/**
 * The branch a proxy push update created or moved (not a deletion). The proxy lets a session push only its own
 * branch (`checkPush`), so an accepted branch update is the run's branch.
 */
export function pushedRunBranch(update: { ref: string; new: string }): { branch: string; sha: string } | null {
  if (!update.ref.startsWith('refs/heads/') || /^0+$/.test(update.new)) return null;
  return { branch: update.ref.slice('refs/heads/'.length), sha: update.new };
}

/** Local commits newer than the pushed tip: all before the first push, null when the tip is not among them. */
function unpushed(shas: readonly string[], commits: number, pushed: RunPushedTip | null): number | null {
  if (!pushed) return commits;
  const i = shas.indexOf(pushed.sha);
  return i >= 0 ? i : null;
}

/** `GET /runs/:id/git` from a node's `run.git_status` answer (a running run). */
export function gitStatusFromNode(run: Run, repos: readonly RunGitStatusRepo[], at: string): RunGitStatus {
  return {
    run_id: run.id,
    at,
    source: 'node',
    error: null,
    repos: repos.map((r) => {
      const pushed = run.pushed?.[r.repo] ?? null;
      return {
        repo: r.repo,
        branch: r.branch,
        commits: r.commits,
        sha: r.sha,
        message: r.message,
        pushed,
        unpushed: r.error ? null : unpushed(r.shas, r.commits, pushed),
        error: r.error,
      };
    }),
  };
}

/**
 * `GET /runs/:id/git` from what the run recorded: its post-run commits and branches, and its pushed tips. `source` is
 * `run` when it has any, else `none` (with `error` when the node could not be asked).
 */
export function gitStatusFromRun(run: Run, error: string | null = null): RunGitStatus {
  const names = [
    ...new Set([...Object.keys(run.branches), ...run.commits.map((c) => c.repo), ...Object.keys(run.pushed ?? {})]),
  ];
  if (names.length === 0) return { run_id: run.id, at: null, source: 'none', error, repos: [] };
  return {
    run_id: run.id,
    at: run.ended_at,
    source: 'run',
    error,
    repos: names.map((repo) => {
      const commits = run.commits.filter((c) => c.repo === repo);
      const pushed = run.pushed?.[repo] ?? null;
      const shas = commits.map((c) => c.sha);
      return {
        repo,
        branch: run.branches[repo] ?? pushed?.branch ?? `vibem/run-${run.id}`,
        commits: commits.length,
        sha: commits[0]?.sha ?? pushed?.sha ?? null,
        message: commits[0]?.message ?? null,
        pushed,
        // Before run.exit the run has no commit list: what was pushed is all that is known.
        unpushed: commits.length === 0 && pushed ? 0 : unpushed(shas, commits.length, pushed),
        error: null,
      };
    }),
  };
}

/** The runs repository as far as recording pushed tips needs it. */
export interface PushedRuns {
  get(id: string): Pick<Run, 'id' | 'pushed'> | undefined;
  update(id: string, patch: { pushed: Pushed }): unknown;
}

/** Records `tip` as the pushed tip of `repo` on the run (task VM-944); no-op for an unknown run or an older tip. */
export function recordPushedTip(runs: PushedRuns, runId: string, repo: string, tip: RunPushedTip): void {
  const run = runs.get(runId);
  if (!run) return;
  const next = withPushedTip(run.pushed, repo, tip);
  const old = run.pushed?.[repo];
  if (old?.sha === next[repo]?.sha && old?.at === next[repo]?.at) return;
  runs.update(runId, { pushed: next });
}

/**
 * A push through the master's git proxy the upstream took (VM-806 audit, `result: ok`: HTTP 200 and every ref `ok` in
 * the upstream's report-status, VM-1996): the run's own branch moved
 * to the pushed sha — by the agent's `git push`, or by its node (`node`: push on demand, post-run push, salvage).
 */
export function recordProxyPush(
  runs: PushedRuns,
  push: { run_id: string; repo: string; result: string; node?: true; updates: readonly { ref: string; new: string }[] },
  at: string,
): void {
  if (push.result !== 'ok') return;
  for (const u of push.updates) {
    const moved = pushedRunBranch(u);
    if (moved) recordPushedTip(runs, push.run_id, push.repo, { ...moved, at, by: push.node ? 'node' : 'agent' });
  }
}
