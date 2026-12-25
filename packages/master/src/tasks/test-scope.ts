/**
 * What a test session beside dev verifies (task VM-183, SPEC §17.35): with `workflow.mode` parallel (VM-1608), dev runs keep
 * working and merging while a test session runs, so the session verifies `merge_to` as of its start. It takes only the
 * tasks in `review` that reached review before it was created and whose runs had ended by then (the scheduler starts
 * it only when no merge of an ended run is in flight, so their work is on `merge_to`). Tasks that reach review later
 * stay in `review` for the next test session — they are not skipped, only not offered to this one. A run's merge can also
 * land long after the run ended and its tasks reached review (held for the owner's approval, waiting for its node): work
 * that landed after the session started is not in its checkout either (VM-2984, {@link landedAfter}).
 *
 * The same rule holds for parallel test sessions (`workflow.max_merge_test_runs` > 1, task VM-333): there a review task
 * also goes to one session only — {@link claimedByOtherTests} names the tasks other active test sessions hold.
 *
 * The work cycle does not narrow it (VM-1874; VM-1608 held back review tasks of a cycle later than the testing one): a
 * task that reached review before the session started is always eligible, whichever cycle it belongs to. Before, a
 * testing cycle left over from a pass whose end was missed hid every later cycle's review tasks from every test run
 * while the full cycle also stopped dev runs — nothing was verified, merged or started.
 *
 * With `workflow.mode` direct and one session nothing else of the project runs beside a test session and every
 * review task is in scope.
 */
import { claimIds, superseded } from './claims.js';
import { workCycle, type Run, type Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { projectConfigOf } from '../runs/side-modes.js';

type ScopeRepos = Pick<Repositories, 'runs' | 'projects'> &
  Partial<Pick<Repositories, 'history' | 'config' | 'events' | 'tasks'>>;

const ACTIVE = new Set(['queued', 'starting', 'running', 'idle']);
/** Runs created longer ago than this before the test session are not looked at (a work run lasts hours at most). */
const LOOKBACK_MS = 2 * 24 * 3600_000;

/** When the task last entered `review` (its history), or null when its history does not say. */
export function reviewSince(repos: Pick<ScopeRepos, 'history'>, task: Pick<Task, 'id'>): string | null {
  const records = repos.history?.list('task', task.id, 200) ?? [];
  let since: string | null = null;
  for (const r of records) {
    if ((r.data as { status?: unknown }).status !== 'review') break;
    since = r.at;
  }
  return since;
}

/**
 * Whether a task's work reached its merge branch only after `start` (VM-2984): a run-end merge (`run.merged` that moved
 * the branch) of a work run that did the task, or of the merge task its conflicting branch waited for. Not when the same
 * run's review had merged the task before `start` (VM-1603: only later commits landed), nor for a run whose work a later
 * run replaced.
 */
function landedAfter(repos: ScopeRepos, projectId: string, start: string): (task: Task) => boolean {
  const late = new Map<string, Run[]>();
  const seen = new Set<string>();
  for (const e of repos.events?.list({ project_id: projectId, type: 'run.merged', since: start }) ?? []) {
    const status = (e.data as { result?: { status?: unknown } }).result?.status;
    if (e.ts <= start || !e.run_id || seen.has(e.run_id) || (status !== 'merged' && status !== 'fast_forward'))
      continue;
    seen.add(e.run_id);
    const r = repos.runs.get(e.run_id) as Run | undefined;
    if (!r || r.mode === 'test') continue;
    for (const id of claimIds(r)) late.set(id, [...(late.get(id) ?? []), r]);
  }
  const isLate = (task: Task) =>
    (late.get(task.id) ?? []).some(
      (r) => !superseded(r, task) && !Object.values(task.merged ?? {}).some((m) => m.run_id === r.id && m.at <= start),
    );
  return (task) =>
    late.size > 0 &&
    (isLate(task) ||
      task.depends_on.some((id) => {
        const dep = late.has(id) ? repos.tasks?.get(id) : undefined;
        return dep?.type === 'merge' && isLate(dep);
      }));
}

/**
 * The scope filter of a test run (null = every task is in scope: not a test run, or the setting is off). Only `review`
 * tasks are filtered; ready test tasks are always in scope.
 */
export function testRunScope(repos: ScopeRepos, run: Run | undefined): ((task: Task) => boolean) | null {
  if (!run || run.mode !== 'test' || !repos.config) return null;
  const config = projectConfigOf({ config: repos.config, projects: repos.projects }, run.project_id);
  if (!workCycle(config).testsBeside && workCycle(config).testSessions <= 1) return null;
  const start = run.created_at;
  const startMs = Date.parse(start);
  // Tasks of work runs that had not ended when the test session started: their work was not on `merge_to` yet.
  const unmerged = new Set<string>();
  const lookback = new Date(startMs - LOOKBACK_MS).toISOString();
  for (const r of repos.runs.list({ project_id: run.project_id, since: lookback })) {
    if (r.id === run.id || r.mode === 'test') continue;
    const open = r.ended_at ? r.ended_at > start : ACTIVE.has(r.status);
    if (open) for (const id of claimIds(r)) unmerged.add(id);
  }
  const landedLate = landedAfter(repos, run.project_id, start);
  return (task) => {
    if (task.status !== 'review') return true;
    if (landedLate(task)) return false;
    // Merged on review before the session started (VM-1603): its work is in the session's checkout.
    const mergedBefore = Object.values(task.merged ?? {}).some((m) => m.at <= start);
    if (unmerged.has(task.id) && !mergedBefore) return false;
    const since = reviewSince(repos, task);
    return since === null || since <= start;
  };
}

/**
 * Whether a parallel test session's checkout lacks a review task's work because it reached review (VM-1962) or its
 * merge branch (VM-2984) after the session started: `verify` refuses it like `tasks/next` does. Work merged before the start is in the checkout; a
 * session in a project without parallel tests (one session per pass, not beside dev) is never refused.
 */
export function reviewedAfterCheckout(repos: ScopeRepos, run: Run, task: Task): boolean {
  if (run.mode !== 'test' || task.status !== 'review' || !repos.config) return false;
  const config = projectConfigOf({ config: repos.config, projects: repos.projects }, run.project_id);
  if (!workCycle(config).testsBeside && workCycle(config).testSessions <= 1) return false;
  const start = run.created_at;
  if (landedAfter(repos, run.project_id, start)(task)) return true;
  if (Object.values(task.merged ?? {}).some((m) => m.at <= start)) return false;
  const since = reviewSince(repos, task);
  return since !== null && since > start;
}

/** A lost run's work may still be salvaged this long after it ended (VM-529); afterwards its tasks are testable. */
export const LOST_SALVAGE_GRACE_MS = 24 * 3600_000;
const MERGE_DONE = new Set(['review', 'verified', 'done']);
const MERGE_DROPPED = new Set(['cancelled']);

/** Run ids a merge task names through their branch (`vibem/run-<id>` or any agent branch holding the run's ULID). */
const RUN_BRANCH = /vibem\/run-([0-9A-HJKMNP-TV-Z]{26})(?![0-9A-Za-z])/gi;

/** The runs (ids, upper case) whose branch a merge task names in its title or description (VM-654). */
export function runsNamedByMerge(task: Pick<Task, 'type' | 'title' | 'description'>): string[] {
  if (task.type !== 'merge') return [];
  const text = `${task.title}\n${task.description ?? ''}`;
  return [...new Set([...text.matchAll(RUN_BRANCH)].map((m) => m[1]!.toUpperCase()))];
}

/** Whether a merge task is about this run's work: it names the run's branch (recorded or default) or its id. */
export function mergeNamesRun(task: Pick<Task, 'title' | 'description'>, run: Pick<Run, 'id' | 'branches'>): boolean {
  const text = `${task.title}\n${task.description ?? ''}`.toUpperCase();
  if (text.includes(run.id.toUpperCase())) return true;
  return Object.values(run.branches ?? {}).some((b) => b && text.includes(b.toUpperCase()));
}

/**
 * A cancelled merge task replaced by another (VM-661): every run whose branch it names has another merge task naming
 * that branch in review/verified/done (e.g. it was cancelled as a duplicate of one that merged the branch). As a
 * dependency it then counts as satisfied — the branch is merged — instead of blocking the run's review tasks forever.
 */
export function supersededMerge(repos: Pick<Repositories, 'runs' | 'tasks'>, dep: Task | undefined): boolean {
  if (!dep || dep.type !== 'merge' || !MERGE_DROPPED.has(dep.status)) return false;
  const runIds = runsNamedByMerge(dep);
  if (runIds.length === 0) return false;
  const merges = repos.tasks
    .list(dep.project_id)
    .filter((t) => t.type === 'merge' && t.id !== dep.id && MERGE_DONE.has(t.status));
  return runIds.every((id) => {
    const run = repos.runs.get(id);
    return merges.some((m) => (run ? mergeNamesRun(m, run) : runsNamedByMerge(m).includes(id)));
  });
}

/** The repo a merge task of a conflicting branch names (`Merge <branch> into <base> (<repo>)`, `runs/merge.ts`). */
export function mergeTaskRepo(title: string): string | null {
  return /^Merge \S+ into \S+ \(([^()]+)\)$/.exec(title)?.[1] ?? null;
}

/**
 * Whether a review task's work is on its merge branches already although its run is active (task VM-1603): the run's
 * review merged it per task, so its `merged` record names a repo merged by that run. Repos the record lacks had no
 * commits of this task (the run's review integrates every repo it changed).
 */
export function mergedByRun(task: Pick<Task, 'merged'>, run: Pick<Run, 'id'>): boolean {
  return Object.values(task.merged ?? {}).some((m) => m.run_id === run.id);
}

/**
 * Review tasks whose work is not on the merge branch yet (VM-529), with why — no test run is offered them (`next`,
 * the run's own tasks, the review queue in its prompt). By the newest non-test run that worked on the task:
 * - still active (queued … idle): its branch is merged when it ends — unless the run's review merged the task already
 *   (a `merged` record of that run, VM-1603);
 * - `lost` less than {@link LOST_SALVAGE_GRACE_MS} ago: its node may still salvage the work, which then becomes a
 *   merge task the task depends on (VM-528). Merged = a merge task the task depends on, or any merge task naming the
 *   run's branch (`vibem/run-<id>`, filed by hand or by the salvage; VM-654), reached review/verified/done;
 * - ended with work its node still tries to push (`stamps.work_kept`, VM-2283): the same;
 * - ended with its merge still queued or waiting for its node (`stamps.merge_pending`, VM-2984), e.g. a held merge the
 *   owner just approved: until it is through.
 * Merge conflicts and salvaged branches are dependencies (merge tasks), which `next` checks on its own.
 */
export function unmergedReview(
  repos: Pick<Repositories, 'runs' | 'tasks'>,
  projectId: string,
  now: number,
  selfRunId?: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const review = repos.tasks.list(projectId, { status: 'review' });
  if (review.length === 0) return out;
  const wanted = new Set(review.map((t) => t.id));
  const last = new Map<string, Run>();
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const runs = repos.runs
    .list({ project_id: projectId, since })
    .filter((r) => r.id !== selfRunId && r.mode !== 'test')
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const r of runs) for (const id of claimIds(r)) if (wanted.has(id)) last.set(id, r);
  let merges: Task[] | null = null;
  for (const task of review) {
    const r = last.get(task.id);
    if (!r) continue;
    if (ACTIVE.has(r.status)) {
      // Merged on review (VM-1603): its work is on the merge branch while the run goes on.
      if (mergedByRun(task, r)) continue;
      out.set(task.id, `its run ${r.id} is still ${r.status}; its work is merged when the run ends`);
      continue;
    }
    if (r.stamps?.merge_pending?.length && !mergedByRun(task, r)) {
      out.set(task.id, `the merge of its run ${r.id} has not finished yet`);
      continue;
    }
    if (r.status !== 'lost' && !r.stamps?.work_kept) continue;
    const what = r.status === 'lost' ? 'was lost' : 'ended with work that is not pushed yet';
    // Merged on review before the run was lost (VM-1605): its work is on the merge branch, salvage or not.
    if (mergedByRun(task, r)) continue;
    const ended = Date.parse(r.ended_at ?? r.created_at);
    if (!Number.isFinite(ended) || now - ended > LOST_SALVAGE_GRACE_MS) continue;
    const salvaged = task.depends_on.some((id) => {
      const dep = repos.tasks.get(id);
      return dep?.type === 'merge' && MERGE_DONE.has(dep.status);
    });
    if (salvaged) continue;
    merges ??= repos.tasks.list(projectId).filter((t) => t.type === 'merge' && !MERGE_DROPPED.has(t.status));
    const named = merges.filter((m) => mergeNamesRun(m, r));
    if (named.some((m) => MERGE_DONE.has(m.status))) continue;
    const branch = Object.values(r.branches ?? {})[0] ?? `vibem/run-${r.id}`;
    out.set(
      task.id,
      named.length
        ? `its run ${r.id} ${what}; merge task ${named.map((m) => m.key).join(', ')} merges its branch ${branch} first`
        : `its run ${r.id} ${what}; its work is not merged: a salvaged branch becomes a merge task, or file a merge ` +
            `task for ${branch} (vibem task add --type merge)`,
    );
  }
  return out;
}

/**
 * Why a dependency in `review` is not on the merge branch yet (VM-923), else null. A dependency in review unblocks dev
 * and test work (task 532) only once its work is merged: not while its run is still active or lost before a salvage
 * ({@link unmergedReview}, computed once per call site and passed in as `unmerged`), and not while its branch waits
 * for the conflict merge task it depends on (`runs/merge.ts` adds it, VM-529): a merge task in `review` itself counts
 * once its merge run ended (the same rule, recursively), `verified`/`done` counts, a cancelled one only when another
 * merge of the same branch replaced it (VM-661).
 */
export function unmergedDependency(
  repos: Pick<Repositories, 'runs' | 'tasks'>,
  dep: Task,
  unmerged: ReadonlyMap<string, string>,
  seen: Set<string> = new Set(),
): string | null {
  if (dep.status !== 'review' || seen.has(dep.id)) return null;
  seen.add(dep.id);
  const why = unmerged.get(dep.id);
  if (why) return why;
  for (const id of dep.depends_on) {
    const merge = repos.tasks.get(id);
    if (!merge || merge.type !== 'merge') continue;
    if (merge.status === 'verified' || merge.status === 'done') continue;
    if (merge.status === 'review') {
      const inner = unmergedDependency(repos, merge, unmerged, seen);
      if (inner) return `merge task ${merge.key} merges its branch first: ${inner}`;
      continue;
    }
    if (MERGE_DROPPED.has(merge.status) && supersededMerge(repos, merge)) continue;
    return `its branch did not merge cleanly: merge task ${merge.key} (${merge.status}) merges it first`;
  }
  return null;
}

/**
 * Tasks held by the project's other active test sessions (task VM-333): a task a test run took through `vibem next`
 * or acted on is in its `task_ids`; no other test session is offered it while that run is active. When the run ends,
 * the tasks it left in `review` are free again.
 */
export function claimedByOtherTests(
  repos: Pick<Repositories, 'runs'>,
  projectId: string,
  runId: string | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const status of ACTIVE) {
    for (const r of repos.runs.list({ project_id: projectId, mode: 'test', status: status as Run['status'] })) {
      if (r.id === runId) continue;
      for (const id of claimIds(r)) out.add(id);
    }
  }
  return out;
}

/**
 * Review tasks a new test session could take now (task VM-333, the scheduler's measure for further parallel
 * sessions): in `review`, not held by any active run of the project (a test session that claimed it, a dev or merge
 * run still working on it).
 */
export function unclaimedReview(repos: Pick<Repositories, 'runs' | 'tasks'>, projectId: string): number {
  const held = new Set<string>();
  for (const status of ACTIVE) {
    for (const r of repos.runs.list({ project_id: projectId, status: status as Run['status'] })) {
      for (const id of claimIds(r)) held.add(id);
    }
  }
  return repos.tasks.list(projectId, { status: 'review' }).filter((t) => !held.has(t.id)).length;
}
