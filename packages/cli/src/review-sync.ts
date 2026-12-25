/**
 * Per-task merge from the run's side (task VM-1604, workflow v2, proposal VM-1592 §4.1 steps 1–2): inside a dev run,
 * `vibem task review <KEY>` brings every writable session repo with new commits up to date with its `merge_to`, pushes
 * the run branch and asks the master to merge the task (`integrate`, VM-1603):
 *
 * 1. `git fetch origin <merge_to>`; repos without new work are skipped unless all are already contained (VM-1997). A
 *    remote without `merge_to` yet (an empty remote, VM-69) gets the run branch pushed and the task goes to review
 *    unmerged: the run-end merge creates the branch (VM-2005).
 * 2. `merge_to` not in HEAD → `git merge --no-edit origin/<merge_to>`. A conflict stops with exit 3 `behind_merge_to`
 *    and the files (the merge stays in progress for the agent to resolve); a clean merge where both sides changed the
 *    same files stops too, after the merge commit, so the agent re-runs those tests first.
 * 3. `git push origin HEAD:<run branch>` (the master's proxy takes the run's own branch only, VM-806).
 * 4. `POST /tasks/:id/review {integrate: [{repo, sha}]}`. A 409 `merge_conflict` (another task merged meanwhile) loops
 *    back to step 1 within this call.
 *
 * Sync conflicts and 409s count as failed attempts per task (kept in the workspace's git dir); after
 * {@link REVIEW_ATTEMPTS}, or with `--no-merge`, the task goes to review unmerged and merges when the run ends.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TaskIntegration } from '@vibem/shared';
import { uiPaths } from '@vibem/shared/light';

/** Exit code of a review stopped because `merge_to` moved under the run (`behind_merge_to`). */
export const BEHIND_EXIT = 3;
/** Failed per-task merge attempts of one task before it goes to review unmerged. */
export const REVIEW_ATTEMPTS = 3;
/** The node's push URL of repos a run may not push (workspace.ts `DEAD_PUSH_URL_PREFIX`). */
const DEAD_PUSH = 'vibem-push-denied://';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs git in `dir`; never throws for a non-zero exit. */
export type GitRun = (dir: string, args: readonly string[]) => Promise<GitResult>;

export const hostGit: GitRun = (dir, args) =>
  new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : 1
        : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

/** A session repo as the run's clone plan lists it (`packages/node/src/clone-plan.ts`). */
export interface PlanRepo {
  name: string;
  role: string;
  dir: string;
  track: string;
  pushurl?: string;
}
export interface Plan {
  branch: string;
  repos: PlanRepo[];
}

/**
 * The run's clone plan: `$VIBEM_CLONE_PLAN`, else `meta/clone-plan.json` beside the session's workspace (searched
 * upwards from `cwd`); null when there is none (not inside a run session).
 */
export async function readPlan(env: Readonly<Record<string, string | undefined>>, cwd: string): Promise<Plan | null> {
  const given = env.VIBEM_CLONE_PLAN ? await planAt(env.VIBEM_CLONE_PLAN) : null;
  return given ?? (await findSession(cwd))?.plan ?? null;
}

/** The root of the session's workspace that `cwd` is in (also from a subfolder or a nested repo); null outside a run. */
export async function sessionWorkspace(cwd: string): Promise<string | null> {
  return (await findSession(cwd))?.dir ?? null;
}

async function planAt(path: string): Promise<Plan | null> {
  try {
    const plan = JSON.parse(await readFile(path, 'utf8')) as Partial<Plan>;
    return typeof plan.branch === 'string' && Array.isArray(plan.repos) ? (plan as Plan) : null;
  } catch {
    return null;
  }
}

/** The nearest folder from `cwd` upwards with a clone plan in the `meta` folder beside it. */
async function findSession(cwd: string): Promise<{ dir: string; plan: Plan } | null> {
  let dir = cwd;
  for (;;) {
    const up = dirname(dir);
    const plan = await planAt(join(up, 'meta', 'clone-plan.json'));
    if (plan) return { dir, plan };
    if (up === dir) return null;
    dir = up;
  }
}

/** Repos the run pushes its branch to: not reference, a live push URL. */
export function writableRepos(plan: Plan): PlanRepo[] {
  return plan.repos.filter((r) => r.role !== 'reference' && (!r.pushurl || !r.pushurl.startsWith(DEAD_PUSH)));
}

export type RepoSync =
  | { repo: string; status: 'nothing' }
  | { repo: string; status: 'ready'; sha: string; merged: boolean }
  /** `merge_to` does not merge cleanly: the merge is in progress with conflicts in `files`. */
  | { repo: string; status: 'conflict'; files: string[] }
  /** Merged cleanly, but `files` changed on both sides: re-run their tests before reviewing again. */
  | { repo: string; status: 'overlap'; files: string[] }
  /**
   * The remote has no `merge_to` branch yet (an empty remote, a new project's first run: VM-69 `remote_empty`, or
   * `branch_missing`): the run branch with new commits is pushed, and the task goes to review unmerged so the run-end
   * merge creates the branch (VM-2005).
   */
  | { repo: string; status: 'no_merge_to'; sha: string };

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

async function must(git: GitRun, dir: string, args: readonly string[], what: string): Promise<string> {
  const r = await git(dir, args);
  if (r.code !== 0) throw new Error(`${what} failed in ${dir}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout;
}

/** Steps 1–3 for one repo. Throws on a git failure other than a merge conflict (fetch, push). */
export async function syncRepo(git: GitRun, repo: PlanRepo, branch: string): Promise<RepoSync> {
  const { dir, track } = repo;
  const remote = `refs/remotes/origin/${track}`;
  const fetched = await git(dir, ['fetch', '--quiet', 'origin', `+refs/heads/${track}:${remote}`]);
  if (fetched.code !== 0) {
    // `--exit-code`: 2 = the remote answered and has no such branch; anything else is the fetch's own failure.
    const probe = await git(dir, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${track}`]);
    if (probe.code !== 2) {
      throw new Error(
        `git fetch origin ${track} failed in ${dir}: ${(fetched.stderr || fetched.stdout).trim().slice(0, 500)}`,
      );
    }
    // No commit yet (an unborn branch): nothing of this repo to review.
    if ((await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).code !== 0) {
      return { repo: repo.name, status: 'nothing' };
    }
    await must(git, dir, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], `git push origin ${branch}`);
    const sha = (await must(git, dir, ['rev-parse', 'HEAD'], 'git rev-parse')).trim();
    return { repo: repo.name, status: 'no_merge_to', sha };
  }
  // An unborn session branch (no commit yet) has no work to review.
  if ((await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).code !== 0) {
    return { repo: repo.name, status: 'nothing' };
  }
  const ahead = Number((await must(git, dir, ['rev-list', '--count', `${remote}..HEAD`], 'git rev-list')).trim());
  if (!ahead) return { repo: repo.name, status: 'nothing' };
  let merged = false;
  const contained = (await git(dir, ['merge-base', '--is-ancestor', remote, 'HEAD'])).code === 0;
  if (!contained) {
    const base = (await must(git, dir, ['merge-base', 'HEAD', remote], 'git merge-base')).trim();
    const ours = new Set(lines(await must(git, dir, ['diff', '--name-only', base, 'HEAD'], 'git diff')));
    const both = lines(await must(git, dir, ['diff', '--name-only', base, remote], 'git diff')).filter((f) =>
      ours.has(f),
    );
    const merge = await git(dir, ['merge', '--no-edit', remote]);
    if (merge.code !== 0) {
      const files = lines((await git(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout);
      if (files.length === 0) throw new Error(`git merge ${remote} failed in ${dir}: ${merge.stderr.trim()}`);
      return { repo: repo.name, status: 'conflict', files };
    }
    merged = true;
    if (both.length) return { repo: repo.name, status: 'overlap', files: both };
  }
  await must(git, dir, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], `git push origin ${branch}`);
  const sha = (await must(git, dir, ['rev-parse', 'HEAD'], 'git rev-parse')).trim();
  return { repo: repo.name, status: 'ready', sha, merged };
}

/**
 * The web UI files the run branch changes against `merge_to` in its writable repos (VM-1777): `vibem task review`
 * reminds a dev run of the before/after screenshots when there are any and the task has none. Best effort: a repo
 * whose `merge_to` is unknown locally is skipped.
 */
export async function changedUiPaths(git: GitRun, repos: readonly PlanRepo[]): Promise<string[]> {
  const out: string[] = [];
  for (const repo of repos) {
    const base = await git(repo.dir, ['merge-base', 'HEAD', `refs/remotes/origin/${repo.track}`]);
    if (base.code !== 0) continue;
    const diff = await git(repo.dir, ['diff', '--name-only', base.stdout.trim(), 'HEAD']);
    if (diff.code === 0)
      out.push(...uiPaths(lines(diff.stdout)).map((f) => (repo.role === 'workspace' ? f : `${repo.name}/${f}`)));
  }
  return out;
}

/** Failed attempts per task key, in the workspace's git dir (survives the agent's retries, not the session). */
export interface AttemptStore {
  get(key: string): Promise<number>;
  set(key: string, n: number): Promise<void>;
}

export function fileAttempts(path: string): AttemptStore {
  const load = async () => {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as Record<string, number>;
    } catch {
      return {};
    }
  };
  return {
    get: async (key) => (await load())[key] ?? 0,
    set: async (key, n) => {
      const all = await load();
      if (n) all[key] = n;
      else delete all[key];
      await writeFile(path, `${JSON.stringify(all)}\n`).catch(() => undefined);
    },
  };
}

/** The review call: resolves with the answer's integration, or `conflict` for a 409 `merge_conflict`. */
export type ReviewCall = (
  integrate: { repo: string; sha: string }[] | null,
) => Promise<{ conflict: { repo: string; files: string[] } | null; integration?: TaskIntegration[] }>;

export interface ReviewInRun {
  git: GitRun;
  repos: readonly PlanRepo[];
  branch: string;
  key: string;
  review: ReviewCall;
  attempts: AttemptStore;
  noMerge?: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * When one commit fixes several tasks, a previous review may already have landed it (VM-1997).
 * Only name a commit actually pushed on this run's branch. A local tracking ref may be stale.
 */
async function containedTip(git: GitRun, repo: PlanRepo, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const head = await git(repo.dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code !== 0) return null; // an unborn branch
  const sha = head.stdout.trim();
  const tips = await must(git, repo.dir, ['ls-remote', '--refs', 'origin', ref], 'git ls-remote');
  return lines(tips).includes(`${sha}\t${ref}`) ? sha : null;
}

/** Steps 1–4 with the retry loop; returns the exit code (0 reviewed, {@link BEHIND_EXIT} stopped). */
export async function reviewInRun(o: ReviewInRun): Promise<number> {
  if (o.noMerge) {
    await o.review(null);
    o.out(`${o.key}: in review unmerged (--no-merge); its work merges when the run ends`);
    return 0;
  }
  let failed = await o.attempts.get(o.key);
  for (;;) {
    if (failed >= REVIEW_ATTEMPTS) {
      await o.review(null);
      await o.attempts.set(o.key, 0);
      o.out(
        `${o.key}: in review unmerged after ${failed} failed merge attempts; its work merges when the run ends ` +
          `(a conflict there becomes a merge task)`,
      );
      return 0;
    }
    const ready: { repo: string; sha: string }[] = [];
    const unborn: string[] = [];
    for (const repo of o.repos) {
      const s = await syncRepo(o.git, repo, o.branch);
      if (s.status === 'no_merge_to') {
        unborn.push(`${s.repo} (${repo.track})`);
        continue;
      }
      if (s.status === 'conflict' || s.status === 'overlap') {
        if (s.status === 'conflict') await o.attempts.set(o.key, failed + 1);
        o.err(behindMessage(o.key, repo, s.status, s.files, failed + (s.status === 'conflict' ? 1 : 0)));
        return BEHIND_EXIT;
      }
      if (s.status === 'ready') ready.push({ repo: s.repo, sha: s.sha });
    }
    // A merge branch the remote does not have yet is created by the run-end merge (VM-69, VM-2005): the task goes to
    // review unmerged, its branch is pushed.
    if (unborn.length) {
      await o.review(null);
      await o.attempts.set(o.key, 0);
      o.out(
        `${o.key}: in review unmerged; the remote has no merge branch yet in ${unborn.join(', ')}: the run-end merge ` +
          'creates it with your pushed branch',
      );
      return 0;
    }
    // Never let an unchanged repo from an earlier task stand in for new work in a different repo.
    if (!ready.length) {
      for (const repo of o.repos) {
        const sha = await containedTip(o.git, repo, o.branch);
        if (sha) ready.push({ repo: repo.name, sha });
      }
    }
    const answer = await o.review(ready.length ? ready : null);
    if (!answer.conflict) {
      await o.attempts.set(o.key, 0);
      const merged = (answer.integration ?? []).filter((i) =>
        ['merged', 'fast_forward', 'up_to_date'].includes(i.status),
      );
      const other = (answer.integration ?? []).filter((i) => !merged.includes(i));
      o.out(
        `${o.key}: in review` +
          (merged.length
            ? `; merged ${merged.map((i) => i.repo).join(', ')}`
            : ready.length
              ? ''
              : '; nothing to merge') +
          (other.length
            ? `; ${other.map((i) => `${i.repo} ${i.status}${i.message ? `: ${i.message}` : ''}`).join('; ')}`
            : ''),
      );
      return 0;
    }
    failed += 1;
    await o.attempts.set(o.key, failed);
    o.err(
      `${o.key}: ${answer.conflict.repo} moved while merging (another task merged first); syncing again ` +
        `(attempt ${failed} of ${REVIEW_ATTEMPTS})`,
    );
  }
}

function behindMessage(
  key: string,
  repo: PlanRepo,
  kind: 'conflict' | 'overlap',
  files: string[],
  failed: number,
): string {
  const list = files.slice(0, 30).map((f) => `  ${f}`);
  if (files.length > 30) list.push(`  … ${files.length - 30} more`);
  const where = repo.role === 'workspace' ? '' : ` (in ${repo.dir})`;
  const left = REVIEW_ATTEMPTS - failed;
  return [
    kind === 'conflict'
      ? `behind_merge_to: ${repo.track} of ${repo.name}${where} moved and does not merge cleanly into your branch; the ` +
        `merge is in progress. Conflicting files:`
      : `behind_merge_to: ${repo.track} of ${repo.name}${where} moved; it merged cleanly into your branch, but these ` +
        `files changed on both sides:`,
    ...list,
    kind === 'conflict'
      ? `Resolve them, re-run the tests of the touched files, commit, then \`vibem task review ${key}\` again` +
        (left > 0 ? ` (${left} attempt${left === 1 ? '' : 's'} left before it goes to review unmerged).` : '.')
      : `Re-run the tests of these files (fix and commit if needed), then \`vibem task review ${key}\` again.`,
  ].join('\n');
}
