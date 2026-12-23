/**
 * The gates for dev runs. The review-queue limit (VM-2126, the VM-88 gate back for every `workflow.mode`): at
 * `workflow.max_review_tasks` dev tasks in review a dev run asking for another task gets 409 `review_queue_full`, no dev
 * run starts and test runs start at once. The work cycle gate (task VM-1606; the cycle size went with VM-1786): only
 * `workflow.mode` direct has one: once its dev phase (the first dev run started after the last merge or
 * test run) is `cycle.max_hours` old and a following phase has work (dev tasks in review, a ready merge task), a dev
 * run asking for another task gets 409 `cycle_full` and its prompt tells it to finish, hand over and end, so the merge
 * and test phases follow. Parallel mode has no phase gate: test runs start beside dev as soon as a task waits in review.
 * A run's own tasks and those it filed itself (`created_by` `run:<id>`, VM-881) stay allowed. Merge, design and
 * research tasks are not counted; neither are designs waiting for their review item (VM-218) and tasks behind an
 * owner's merge hold (VM-856).
 */
import {
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type Project,
  type Run,
  type Task,
  type WorkMode,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { awaitingDesignReview, dependencySatisfied, TEST_DEPENDENCY_MET } from './design-review.js';
import { isVariantRun } from './design-variants.js';
import { supersededMerge } from './test-scope.js';
import { HttpError } from '../errors.js';

/** Task types that are not dev work of a cycle (they ride along with a test pass). */
const NO_ROOM_TYPES: ReadonlySet<Task['type']> = new Set(['merge', 'design', 'research']);

export interface CycleState {
  /** The longest dev phase of workflow.mode direct (`cycle.max_hours`). */
  max_hours: number;
  /** Dev tasks in progress. */
  in_progress: number;
  /** Dev tasks in review (designs waiting for their review item excluded). */
  review: number;
  /** When the oldest of those review tasks moved into review; null without one. */
  oldest_review_at: string | null;
}

type CycleRepos = Pick<Repositories, 'tasks'> &
  Partial<Pick<Repositories, 'config' | 'inbox' | 'cycleStats' | 'projects' | 'runs'>>;

/** The project's `cycle`, `workflow` and `review` settings; null when its config does not resolve (never blocks work). */
export function cycleConfig(
  repos: Partial<Pick<Repositories, 'config'>>,
  project: Project,
): Pick<Config, 'cycle' | 'workflow' | 'review'> | null {
  try {
    const { config } = resolveConfig({
      global: (repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    });
    return { cycle: config.cycle, workflow: config.workflow, review: config.review };
  } catch {
    return null;
  }
}

/** Open hold tasks of merges held for the owner's review (VM-856): type merge, labelled `untrusted`. */
export const isMergeHold = (t: Task | undefined): t is Task =>
  !!t && t.type === 'merge' && t.labels.includes('untrusted') && !['done', 'cancelled'].includes(t.status);

/**
 * Whether a subtask no longer keeps its parent open (VM-108): cancelled or at `review.complete_parent_on` (`done`; with
 * `review`, one in review or verified too).
 */
export const subtaskSettled = (status: Task['status'], completeParentOn: 'done' | 'review'): boolean =>
  status === 'done' ||
  status === 'cancelled' ||
  (completeParentOn === 'review' && (status === 'review' || status === 'verified'));

type WaitRepos = Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'config' | 'inbox' | 'projects' | 'runs'>>;

/**
 * What a review task waits for that only dev work or the owner moves (VM-2037, VM-2243): its dependencies and subtasks
 * that keep it from a test run by the rules of the test selection (`TaskService.select`: {@link dependencySatisfied},
 * {@link subtaskSettled}) and that no active run, merge or test pass moves on — ready, blocked, in the backlog, waiting
 * for the owner's check, verified and waiting for the owner's approval, or a design waiting for its review item. No
 * test run can take the task meanwhile (VM-1540), so it makes no test due, holds no dev phase closed, takes no place in
 * the review queue and is no test a drain waits for. Tasks only briefly untestable (their run active, a merge in
 * flight, a device offline) are not listed: they still count.
 */
export function waitsForDevWork(repos: WaitRepos, task: Pick<Task, 'id' | 'project_id' | 'depends_on'>): Task[] {
  const { runs } = repos;
  let designs: Set<string> | null = null;
  const held = (t: Task) =>
    t.status === 'review'
      ? (designs ??= awaitingDesignReview(repos, task.project_id)).has(t.id)
      : t.status !== 'in_progress';
  const deps = task.depends_on
    .map((id) => repos.tasks.get(id))
    .filter((d): d is Task => !!d && !dependencySatisfied(d, TEST_DEPENDENCY_MET) && held(d))
    .filter((d) => !(runs && supersededMerge({ tasks: repos.tasks, runs }, d)));
  const children = repos.tasks.children(task.id);
  if (!children.length) return deps;
  const completeOn = completeParentOn(repos, task.project_id);
  return [...deps, ...children.filter((c) => !subtaskSettled(c.status, completeOn) && held(c))];
}

/** The project's effective `review.complete_parent_on`; `done` when its config is not at hand or does not resolve. */
function completeParentOn(repos: WaitRepos, projectId: string): 'done' | 'review' {
  const project = repos.projects?.get(projectId);
  if (!project) return 'done';
  return cycleConfig(repos, project)?.review.complete_parent_on ?? 'done';
}

/** The filling cycle of a project, computed from its tasks. */
export function cycleState(repos: CycleRepos, projectId: string, cycle: Config['cycle']): CycleState {
  const designs = awaitingDesignReview(repos, projectId);
  const counts = (t: Task) => !NO_ROOM_TYPES.has(t.type) && !designs.has(t.id);
  const inProgress = repos.tasks.list(projectId, { status: 'in_progress' }).filter(counts).length;
  // Tasks behind an owner's merge hold (VM-856, VM-1540) count for neither: the owner decides when they merge.
  const held = (t: Task) => t.depends_on.some((id) => isMergeHold(repos.tasks.get(id)));
  // Nor do tasks waiting for dev work or the owner (VM-2037, VM-2243): no test run can take them before that moved, so
  // they hold no dev phase closed.
  const review = repos.tasks
    .list(projectId, { status: 'review' })
    .filter((t) => counts(t) && !held(t) && waitsForDevWork(repos, t).length === 0);
  const entered = review.length ? (repos.cycleStats?.reviewEnteredAt(review.map((t) => t.id)) ?? {}) : {};
  let oldest: string | null = null;
  for (const t of review) {
    // The move into review (events); a task without one (seeded, imported) by its last change.
    const at = entered[t.id] ?? t.updated_at;
    if (oldest === null || at < oldest) oldest = at;
  }
  return { max_hours: cycle.max_hours, in_progress: inProgress, review: review.length, oldest_review_at: oldest };
}

/**
 * Start of the current dev phase (workflow.mode direct, VM-1785): the first dev run started after the last merge or
 * test run; null without one. `work` = the project's dev, merge and test runs, newest first.
 */
export function devPhaseStart(
  work: readonly (Pick<Run, 'mode' | 'started_at' | 'created_at'> & {
    stamps?: Pick<Run['stamps'], 'first_started_at'>;
  })[],
): string | null {
  const lastOther = work.findIndex((r) => r.mode !== 'dev');
  const first = (lastOther === -1 ? work : work.slice(0, lastOther)).filter((r) => r.mode === 'dev').at(-1);
  // Its first start (VM-2040): a session kept on a usage limit and resumed gets a new `started_at` per segment.
  return first ? (first.stamps?.first_started_at ?? first.started_at ?? first.created_at) : null;
}

const WORK: ReadonlySet<string> = new Set<WorkMode>(['dev', 'merge', 'test']);

/** The dev phase of a direct-mode project that reached `cycle.max_hours` while a following phase has work, else null. */
export function closedDevPhase(
  repos: CycleRepos,
  project: Project,
  now = Date.now(),
): { hours: number; max_hours: number } | null {
  const config = cycleConfig(repos, project);
  if (!config || config.workflow.mode !== 'direct' || !repos.runs) return null;
  const since = devPhaseStart(
    repos.runs.list({ project_id: project.id }).filter((r) => WORK.has(r.mode) && !r.pipeline_step && !isVariantRun(r)),
  );
  if (!since) return null;
  const hours = (now - Date.parse(since)) / 3_600_000;
  if (hours < config.cycle.max_hours) return null;
  const next =
    cycleState(repos, project.id, config.cycle).review > 0 ||
    repos.tasks.list(project.id, { status: 'ready' }).some((t) => t.type === 'merge');
  return next ? { hours, max_hours: config.cycle.max_hours } : null;
}

/** The review queue at its limit (VM-2126): dev tasks in review ({@link CycleState.review}) and `max_review_tasks`. */
export interface ReviewQueue {
  review: number;
  limit: number;
}

/** "15 in review, limit 15": how the pause is named everywhere (CLI, UI, scheduler, 409). */
export const reviewQueueText = (q: ReviewQueue) => `${q.review} in review, limit ${q.limit}`;

/** Whether `review` tasks reach `limit` (`workflow.max_review_tasks`, 0 = off). */
export const isReviewQueueFull = (review: number, limit: number) => limit > 0 && review >= limit;

/**
 * The review-queue limit (VM-2126, the VM-88 gate for every `workflow.mode`): the project's dev tasks waiting in review
 * when they reach `workflow.max_review_tasks`, else null (also at 0 = off). Counted like {@link cycleState}: tasks no
 * test run can take now (behind an owner's merge hold, behind work only dev or the owner moves) do not count, so the pause never waits
 * for work only dev or the owner can move.
 */
export function reviewQueueFull(repos: CycleRepos, project: Project): ReviewQueue | null {
  const config = cycleConfig(repos, project);
  const limit = config?.workflow.max_review_tasks ?? 0;
  if (!config || limit <= 0) return null;
  const review = cycleState(repos, project.id, config.cycle).review;
  return isReviewQueueFull(review, limit) ? { review, limit } : null;
}

/** Why a dev run may take no new task now (VM-1873, VM-2126): the 409 a run gets and the reason the scheduler shows. */
export interface DevGate {
  code: 'review_queue_full' | 'cycle_full';
  /** The 409 message to the run. */
  message: string;
  /** Why no dev run starts (scheduler, stream status). */
  reason: string;
  details: Record<string, number>;
}

/** The dev gate of a project: a full review queue first, then a closed direct-mode dev phase; else null. */
export function devGate(repos: CycleRepos, project: Project, now = Date.now()): DevGate | null {
  const queue = reviewQueueFull(repos, project);
  if (queue) {
    return {
      code: 'review_queue_full',
      message:
        `the review queue is full (${reviewQueueText(queue)}, workflow.max_review_tasks): take no new task — finish ` +
        'the current one, hand it over and end the run, so test runs verify the queue first',
      reason: `dev paused: ${reviewQueueText(queue)} (workflow.max_review_tasks), test runs verify first`,
      details: { review: queue.review, limit: queue.limit },
    };
  }
  const closed = closedDevPhase(repos, project, now);
  if (!closed) return null;
  return {
    code: 'cycle_full',
    message:
      `the dev phase is over (${Math.floor(closed.hours)} h, cycle.max_hours ${closed.max_hours}): take no new task — ` +
      'finish the current one, hand it over and end the run, so the merge and test phases follow',
    reason:
      `work cycle full: the dev phase is over (${Math.floor(closed.hours)} h, cycle.max_hours ${closed.max_hours}), ` +
      'waits for the merge and test pass',
    details: { hours: Math.floor(closed.hours), max_hours: closed.max_hours },
  };
}

/**
 * The scheduler's side of the gate (VM-1873, VM-2126): why a new dev run could take no task now, else null. A dev run
 * started while the review queue is full or the dev phase closed would get a 409 and end empty, so no start path
 * starts one.
 */
export function cycleFullReason(repos: CycleRepos, project: Project, now = Date.now()): string | null {
  return devGate(repos, project, now)?.reason ?? null;
}

/**
 * 409 `review_queue_full` (VM-2126) or `cycle_full` when a dev run asks for a task that is not its own (`taskId` = the
 * task it wants; null = `task next` found none of its own) while {@link devGate} is set. Its own tasks stay allowed,
 * so the one in progress is finished.
 */
export function checkReviewGate(
  repos: CycleRepos,
  project: Project,
  run: Pick<Run, 'id' | 'mode' | 'task_ids'> | undefined,
  taskId: string | null,
  now = Date.now(),
): void {
  if (!run || run.mode !== 'dev') return;
  if (taskId !== null && isRunsOwnTask(repos, run, taskId)) return;
  const gate = devGate(repos, project, now);
  if (!gate) return;
  throw new HttpError(409, gate.code, gate.message, gate.details);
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
