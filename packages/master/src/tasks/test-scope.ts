/**
 * What a test session beside dev verifies (task VM-183, SPEC §17.35): with `parallel.concurrent_test` on, dev runs keep
 * working and merging while a test session runs, so the session verifies `merge_to` as of its start. It takes only the
 * tasks in `review` that reached review before it was created and whose runs had ended by then (the scheduler starts
 * it only when no merge of an ended run is in flight, so their work is on `merge_to`). Tasks that reach review later
 * stay in `review` for the next test session — they are not skipped, only not offered to this one.
 *
 * The same rule holds for parallel test sessions (`parallel.max_test_sessions` > 1, task VM-333): there a review task
 * also goes to one session only — {@link claimedByOtherTests} names the tasks other active test sessions hold.
 *
 * With both settings off nothing else of the project runs beside a test session and every review task is in scope.
 */
import type { Run, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { projectConfigOf } from '../runs/side-modes.js';

type ScopeRepos = Pick<Repositories, 'runs' | 'projects'> & Partial<Pick<Repositories, 'history' | 'config'>>;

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
 * The scope filter of a test run (null = every task is in scope: not a test run, or the setting is off). Only `review`
 * tasks are filtered; ready test tasks are always in scope.
 */
export function testRunScope(repos: ScopeRepos, run: Run | undefined): ((task: Task) => boolean) | null {
  if (!run || run.mode !== 'test' || !repos.config) return null;
  const config = projectConfigOf({ config: repos.config, projects: repos.projects }, run.project_id);
  if (!config.parallel.concurrent_test && config.parallel.max_test_sessions <= 1) return null;
  const start = run.created_at;
  const startMs = Date.parse(start);
  // Tasks of work runs that had not ended when the test session started: their work was not on `merge_to` yet.
  const unmerged = new Set<string>();
  const lookback = new Date(startMs - LOOKBACK_MS).toISOString();
  for (const r of repos.runs.list({ project_id: run.project_id, since: lookback })) {
    if (r.id === run.id || r.mode === 'test') continue;
    const open = r.ended_at ? r.ended_at > start : ACTIVE.has(r.status);
    if (open) for (const id of r.task_ids) unmerged.add(id);
  }
  return (task) => {
    if (task.status !== 'review') return true;
    if (unmerged.has(task.id)) return false;
    const since = reviewSince(repos, task);
    return since === null || since <= start;
  };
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
      for (const id of r.task_ids) out.add(id);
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
      for (const id of r.task_ids) held.add(id);
    }
  }
  return repos.tasks.list(projectId, { status: 'review' }).filter((t) => !held.has(t.id)).length;
}
