/**
 * Releasing a run's tasks (task VM-128): a task that is still `in_progress` when the run holding it ends would never be
 * given out again (dev candidates are `ready` tasks; an `in_progress` task is only picked by its own run). When a run
 * ends in a terminal state, its `in_progress` tasks go back to `ready` — handoff and assumptions kept, a line saying
 * which run released them first in the handoff, `attempts + 1` only when the run failed (a lost run, one the owner
 * stopped or one a node refused at start — `placement refused on this node: …`, VM-226 — is not the task's fault). {@link reconcileOrphanTasks} does the same for `in_progress` tasks no active run
 * holds (master restarts, runs that vanished), at startup and periodically.
 */
import { claimIds, superseded } from './claims.js';
import {
  PLACEMENT_REFUSED_PREFIX,
  PUSH_DENIED_PREFIX,
  type JsonObject,
  type Run,
  type RunStatus,
  type Task,
} from '@vibem/shared';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

export interface ReleaseDeps {
  repos: Pick<Repositories, 'tasks' | 'runs'> & Partial<Pick<Repositories, 'history'>>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

/** Runs that still hold their tasks: active, or an interactive session that may resume (`idle`). */
const HOLDING: readonly RunStatus[] = ['queued', 'starting', 'running', 'idle'];

const HANDOFF_MAX = 65_536;

function release(
  deps: ReleaseDeps,
  task: Task,
  run: Pick<Run, 'id' | 'status'> | null,
  reason: string,
  actor: string,
  countAttempts = true,
) {
  // A node refusing the run at start (a required mount gone since its heartbeat, VM-226) is not the task's fault.
  // Nor is a push the remote refused for the repo's credential (VM-2182).
  const counts =
    countAttempts &&
    run?.status === 'failed' &&
    !reason.includes(PLACEMENT_REFUSED_PREFIX) &&
    !reason.startsWith(PUSH_DENIED_PREFIX);
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const line = run
    ? `Released from run ${run.id} (${run.status}: ${reason}) at ${at}; continue from this handoff.`
    : `Released at ${at}: ${reason}; continue from this handoff.`;
  const handoff = [line, task.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, HANDOFF_MAX);
  const updated =
    deps.repos.tasks.update(task.id, {
      status: 'ready',
      handoff,
      ...(counts ? { attempts: task.attempts + 1 } : {}),
    }) ?? task;
  const event = deps.events?.publish({
    type: 'task.updated',
    project_id: task.project_id,
    actor,
    summary: `${task.key}: in_progress → ready (released: ${run ? `run ${run.status}` : reason})`,
    task_id: task.id,
    ...(run ? { run_id: run.id } : {}),
    data: {
      task: updated,
      action: 'released',
      from: 'in_progress',
      to: 'ready',
      reason,
      ...(run ? { run: run.id, run_status: run.status } : {}),
      attempt_counted: counts,
    } as unknown as JsonObject,
  });
  if (event) deps.repos.history?.linkEvent('task', task.id, event.seq);
  return updated;
}

/** A run ended: its tasks still `in_progress` (held by no other active run) go back to `ready`. */
export function releaseRunTasks(
  deps: ReleaseDeps,
  run: Run,
  reason: string,
  actor = 'system',
  /** `countAttempts: false`: a run killed for memory that is retried automatically (task VM-322). */
  opts: { countAttempts?: boolean } = {},
): Task[] {
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return [];
  const out: Task[] = [];
  for (const id of claimIds(run)) {
    const task = deps.repos.tasks.get(id);
    if (!task || task.status !== 'in_progress') continue;
    if (heldElsewhere(deps, task, run.id)) continue;
    out.push(release(deps, task, run, reason, actor, opts.countAttempts ?? true));
  }
  return out;
}

/**
 * Counts the attempt {@link releaseRunTasks} left out for a run that was to be retried after an OOM kill, when that
 * retry could not start after all (VM-2480).
 */
export function countReleasedAttempts(
  deps: ReleaseDeps,
  taskIds: readonly string[],
  run: Pick<Run, 'id'>,
  reason: string,
): void {
  for (const id of taskIds) {
    const task = deps.repos.tasks.get(id);
    if (!task) continue;
    const updated = deps.repos.tasks.update(id, { attempts: task.attempts + 1 }) ?? task;
    const event = deps.events?.publish({
      type: 'task.updated',
      project_id: task.project_id,
      actor: 'system',
      summary: `${task.key}: attempt counted (run ${run.id} was killed for memory and not retried)`,
      task_id: id,
      run_id: run.id,
      data: { task: updated, action: 'attempt_counted', reason, run: run.id } as unknown as JsonObject,
    });
    if (event) deps.repos.history?.linkEvent('task', id, event.seq);
  }
}

/** Run outcomes whose branch is never merged (SPEC §6.5: only succeeded, stopped and limited runs are). */
const UNMERGED_OUTCOMES: ReadonlySet<RunStatus> = new Set(['lost', 'failed']);
/** Modes whose tasks reach `review` with work on the run branch (a test run verifies, it holds no branch work). */
const BRANCH_MODES: ReadonlySet<Run['mode']> = new Set(['dev', 'merge']);

/** First words of the handoff line {@link reopenUnmergedReview} writes for `runId` (salvage looks for it). */
export const reopenedNote = (runId: string) => `Back from review: run ${runId} ended`;

/**
 * A dev or merge run that ended `lost` or `failed` (VM-632): VibeMachine merges a run's branch only when it ends
 * succeeded/stopped/limited, so the tasks it moved to `review` hold work that never reached the merge branch — a test
 * run cannot verify them, and a merge task in review keeps its lanes paused while no merge run picks it up. They go
 * back to `ready` with a note on top of the handoff (the run, why it ended, the branch it pushed if any; a later salvage
 * adds its branch). No attempt is counted: the work was done, the merge did not happen. Tasks another active run holds
 * and tasks this run merged on review (VM-1789) are left alone.
 */
export function reopenUnmergedReview(deps: ReleaseDeps, run: Run, reason: string, actor = 'system'): Task[] {
  if (!UNMERGED_OUTCOMES.has(run.status) || !BRANCH_MODES.has(run.mode)) return [];
  const pushed = Object.entries(run.branches ?? {}).filter(([repo]) =>
    (run.commits ?? []).some((c) => c.repo === repo),
  );
  const at = new Date((deps.now ?? Date.now)()).toISOString();
  const where = pushed.length
    ? ` Its pushed branch ${pushed.map(([repo, b]) => `\`${b}\` (${repo})`).join(', ')} holds the work: fetch it and ` +
      'merge it into your run branch instead of redoing the work (for a merge task it already holds the resolution).'
    : ' The node may still salvage its work to a branch (a later note names it); otherwise redo what the handoff ' +
      'below describes.';
  const out: Task[] = [];
  for (const id of claimIds(run)) {
    const task = deps.repos.tasks.get(id);
    if (!task || task.status !== 'review' || superseded(run, task)) continue;
    if (heldElsewhere(deps, task, run.id)) continue;
    // Merged on review by this run (VM-1603/1605): its work is in the merge branch already, so it stays test work
    // (SPEC §6.5 "After per-task merges"; VM-1789). Salvage skips the same tasks.
    if (Object.values(task.merged ?? {}).some((m) => m?.run_id === run.id)) continue;
    const line =
      `${reopenedNote(run.id)} ${run.status} (${reason}) at ${at} before its branch was merged, so this task's ` +
      `work is not in the merge branch.${where}`;
    const handoff = [line, task.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, HANDOFF_MAX);
    const updated = deps.repos.tasks.update(task.id, { status: 'ready', handoff }) ?? task;
    const event = deps.events?.publish({
      type: 'task.updated',
      project_id: task.project_id,
      actor,
      summary: `${task.key}: review → ready (run ${run.status} before its branch was merged)`,
      task_id: task.id,
      run_id: run.id,
      data: {
        task: updated,
        action: 'released',
        from: 'review',
        to: 'ready',
        reason,
        run: run.id,
        run_status: run.status,
        attempt_counted: false,
      } as unknown as JsonObject,
    });
    if (event) deps.repos.history?.linkEvent('task', task.id, event.seq);
    out.push(updated);
  }
  return out;
}

function heldElsewhere(deps: ReleaseDeps, task: Task, exceptRun: string | null): boolean {
  return HOLDING.some((status) =>
    deps.repos.runs
      .list({ project_id: task.project_id, status })
      .some(
        (r) => r.id !== exceptRun && (task.status === 'review' || r.mode !== 'test') && claimIds(r).includes(task.id),
      ),
  );
}

/**
 * `in_progress` tasks that no active (or resumable) run holds are released (startup and a periodic tick). A task
 * moved to `in_progress` by the owner or a controller by hand (no run ever held it) is left alone when it changed
 * within `graceMs` (default 30 min).
 */
export function reconcileOrphanTasks(
  deps: ReleaseDeps & { repos: ReleaseDeps['repos'] & Pick<Repositories, 'projects'> },
  graceMs = 30 * 60_000,
): Task[] {
  const now = (deps.now ?? Date.now)();
  const out: Task[] = [];
  for (const project of deps.repos.projects.list()) {
    for (const task of deps.repos.tasks.list(project.id, { status: 'in_progress' })) {
      if (heldElsewhere(deps, task, null)) continue;
      if (now - Date.parse(task.updated_at) < graceMs) continue;
      const last = deps.repos.runs.list({ project_id: task.project_id }).find((r) => r.task_ids.includes(task.id));
      out.push(
        release(
          deps,
          task,
          last ? { id: last.id, status: last.status } : null,
          last ? 'its run is no longer active' : 'no run holds it',
          'system',
        ),
      );
    }
  }
  return out;
}
