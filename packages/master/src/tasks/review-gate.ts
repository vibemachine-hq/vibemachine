/**
 * The work cycle gate for dev runs (task VM-1606, proposal VM-1592 §4.5; before: the review-queue gate of VM-88). A
 * cycle is a batch of at most `cycle.size` tasks that dev runs take and one test pass verifies. Until the stored cycle
 * record (workflow v2 T8) it is computed from task states: the filling cycle holds the dev work that is in progress or
 * in review (not verified yet). **Room** = `cycle.size` − those tasks. A dev run asking for another task without room
 * gets 409 `cycle_full` (`review_queue_full` was its name before) and its prompt tells it to finish, hand over and end.
 * The check and the start run in one synchronous step (one SQLite transaction on the master's single thread), so N
 * parallel runs never overshoot. A run's own tasks and those it filed itself (`created_by` `run:<id>`, VM-881) stay
 * allowed. Merge, design and research tasks ride along with a test pass but take no dev room; designs waiting for their
 * review item (VM-218) and tasks behind an owner's merge hold (VM-856) count for neither.
 */
import { resolveConfig, type Config, type ConfigOverrides, type Project, type Run, type Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { awaitingDesignReview } from './design-review.js';
import { HttpError } from '../errors.js';

/** Task types that take no dev room (they ride along with the next test pass). */
const NO_ROOM_TYPES: ReadonlySet<Task['type']> = new Set(['merge', 'design', 'research']);

export interface CycleState {
  size: number;
  max_hours: number;
  /** Dev tasks in progress. */
  in_progress: number;
  /** Dev tasks in review (designs waiting for their review item excluded). */
  review: number;
  /** size − in_progress − review (≤ 0: the cycle is full). */
  room: number;
  /** When the oldest of those review tasks moved into review; null without one. */
  oldest_review_at: string | null;
}

type CycleRepos = Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'config' | 'inbox' | 'cycleStats'>>;

/** The project's `cycle` settings; null when its config does not resolve (an invalid config never blocks work). */
export function cycleConfig(repos: Partial<Pick<Repositories, 'config'>>, project: Project): Config['cycle'] | null {
  try {
    return resolveConfig({
      global: (repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.cycle;
  } catch {
    return null;
  }
}

/** Open hold tasks of merges held for the owner's review (VM-856): type merge, labelled `untrusted`. */
export const isMergeHold = (t: Task | undefined): t is Task =>
  !!t && t.type === 'merge' && t.labels.includes('untrusted') && !['done', 'cancelled'].includes(t.status);

/** The filling cycle of a project, computed from its tasks. */
export function cycleState(repos: CycleRepos, projectId: string, cycle: Config['cycle']): CycleState {
  const designs = awaitingDesignReview(repos, projectId);
  const counts = (t: Task) => !NO_ROOM_TYPES.has(t.type) && !designs.has(t.id);
  const inProgress = repos.tasks.list(projectId, { status: 'in_progress' }).filter(counts).length;
  // Tasks behind an owner's merge hold (VM-856, VM-1540) count for neither: the owner decides when they merge.
  const held = (t: Task) => t.depends_on.some((id) => isMergeHold(repos.tasks.get(id)));
  const review = repos.tasks.list(projectId, { status: 'review' }).filter((t) => counts(t) && !held(t));
  const entered = review.length ? (repos.cycleStats?.reviewEnteredAt(review.map((t) => t.id)) ?? {}) : {};
  let oldest: string | null = null;
  for (const t of review) {
    // The move into review (events); a task without one (seeded, imported) by its last change.
    const at = entered[t.id] ?? t.updated_at;
    if (oldest === null || at < oldest) oldest = at;
  }
  return {
    size: cycle.size,
    max_hours: cycle.max_hours,
    in_progress: inProgress,
    review: review.length,
    room: cycle.size - inProgress - review.length,
    oldest_review_at: oldest,
  };
}

/** The project's filling cycle when it has no room, else null. */
export function fullCycle(repos: CycleRepos, project: Project): CycleState | null {
  const cycle = cycleConfig(repos, project);
  if (!cycle) return null;
  const state = cycleState(repos, project.id, cycle);
  return state.room <= 0 ? state : null;
}

/**
 * 409 `cycle_full` when a dev run asks for a task that is not its own (`taskId` = the task it wants; null = `task
 * next` found none of its own) while the cycle has no room. Its own tasks stay allowed, so the one in progress is
 * finished.
 */
export function checkReviewGate(
  repos: CycleRepos,
  project: Project,
  run: Pick<Run, 'id' | 'mode' | 'task_ids'> | undefined,
  taskId: string | null,
): void {
  if (!run || run.mode !== 'dev') return;
  if (taskId !== null && isRunsOwnTask(repos, run, taskId)) return;
  const full = fullCycle(repos, project);
  if (!full) return;
  throw new HttpError(
    409,
    'cycle_full',
    `the work cycle is full (${full.in_progress + full.review} of ${full.size} tasks in progress or review): take no ` +
      'new task — finish the current one, hand it over and end the run, so a test pass verifies the cycle',
    {
      size: full.size,
      room: full.room,
      in_progress: full.in_progress,
      review: full.review,
      // Before VM-1606 the answer was `review_queue_full {review, threshold}` (kept for one release).
      alias: 'review_queue_full',
      threshold: full.size,
    },
  );
}

/** The run claimed the task, or filed it itself (`created_by` `run:<id>`, VM-881). */
export function isRunsOwnTask(
  repos: Pick<Repositories, 'tasks'>,
  run: Pick<Run, 'id' | 'task_ids'>,
  taskId: string,
): boolean {
  if (run.task_ids.includes(taskId)) return true;
  return repos.tasks.get(taskId)?.created_by === `run:${run.id}`;
}

/** Share of its context window above which a dev run takes no new task (VM-1607, proposal VM-1592 §4.5 question 1). */
export const CONTEXT_FULL_SHARE = 0.6;

/**
 * 409 `context_full` (VM-1607): an internal safety net, not a setting — a dev run whose last reported context exceeds
 * {@link CONTEXT_FULL_SHARE} of its window takes no new task (finish, hand over, end). Its own tasks stay allowed.
 */
export function checkContextGuard(
  repos: Pick<Repositories, 'tasks'>,
  run: Pick<Run, 'id' | 'mode' | 'task_ids' | 'context_tokens' | 'context_window'> | undefined,
  taskId: string | null,
): void {
  if (!run || run.mode !== 'dev' || !run.context_tokens || !run.context_window) return;
  if (taskId !== null && isRunsOwnTask(repos, run, taskId)) return;
  const share = run.context_tokens / run.context_window;
  if (share <= CONTEXT_FULL_SHARE) return;
  throw new HttpError(
    409,
    'context_full',
    `this session used ${Math.round(share * 100)} % of its context window: take no new task — finish the current ` +
      'one, hand it over and end the run; a fresh run takes the next task',
    { context_tokens: run.context_tokens, context_window: run.context_window, share: Math.round(share * 1000) / 1000 },
  );
}
