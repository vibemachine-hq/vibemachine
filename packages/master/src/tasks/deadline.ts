/**
 * No new task near the deadline (task VM-84): a work run (dev/test/merge) with fewer than `min_minutes_for_new_task`
 * minutes left (derived from the run's limit, `min(30, ⌊limit / 4⌋)`, VM-1601) before its time limit takes no new task — `task next` and
 * `task start` of one it has not claimed answer 409 `too_late_in_run` with the minutes left; its own tasks stay
 * allowed, so it finishes and hands them over instead of being cut off mid-task by the time-out.
 */
import { resolveConfig, runTimings, WORK_MODES, type ConfigOverrides, type Project, type Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';

type WorkMode = (typeof WORK_MODES)[number];
const isWork = (mode: string): mode is WorkMode => (WORK_MODES as readonly string[]).includes(mode);

export interface RunDeadline {
  /** When the run's time limit ends (ms). */
  at: number;
  /**
   * The effective limit (min): the owner's live change (`control.max_run_minutes`), else the limit at start
   * (`stamps.max_run_minutes`, task VM-171), else the mode's config.
   */
  limit_minutes: number;
  /**
   * No new task with fewer minutes left (0 = never): derived from the limit, `min(30, ⌊limit / 4⌋)` (VM-1601), so a
   * short run length never blocks a run's first tasks.
   */
  min_minutes_for_new_task: number;
}

/** The deadline of a started work run, or null (not started, interactive, invalid config). */
export function runDeadline(
  repos: object,
  project: Project,
  run: Pick<Run, 'mode' | 'started_at' | 'control'> & { stamps?: Pick<Run['stamps'], 'max_run_minutes'> | null },
): RunDeadline | null {
  if (!isWork(run.mode) || !run.started_at) return null;
  let mode;
  try {
    mode = resolveConfig({
      global: ((repos as Partial<Pick<Repositories, 'config'>>).config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config.modes[run.mode];
  } catch {
    return null; // an invalid config never blocks work
  }
  // The owner's live change, else the limit the run started with (task VM-171), else today's config (older runs).
  const limit = run.control?.max_run_minutes ?? run.stamps?.max_run_minutes ?? mode.max_run_minutes;
  return {
    at: Date.parse(run.started_at) + limit * 60_000,
    limit_minutes: limit,
    min_minutes_for_new_task: runTimings(limit).min_minutes_for_new_task,
  };
}

/**
 * 409 `finish_requested` when a run asked to "Finish and stop" (VM-1713) asks for a task it has not claimed, else
 * 409 `context_limit` when a run past its context warning (VM-1679) asks for a task it has not claimed, else
 * 409 `too_late_in_run` when a work run near its deadline asks for a task it has not claimed (`taskId`; null = `task
 * next` found none of its own).
 */
export function checkRunDeadline(
  repos: object,
  project: Project,
  run:
    | (Pick<Run, 'mode' | 'started_at' | 'control' | 'task_ids'> & {
        stamps?:
          | (Pick<Run['stamps'], 'max_run_minutes'> & Partial<Pick<Run['stamps'], 'context_warn' | 'finish_request'>>)
          | null;
      })
    | undefined,
  taskId: string | null,
  now: number = Date.now(),
): void {
  if (!run) return;
  if (taskId !== null && run.task_ids.includes(taskId)) return;
  checkFinishRequest(run, taskId);
  // Past its context warning (VM-1679) a run finishes what it has and ends; a fresh run takes the next task.
  const warned = run.stamps && 'context_warn' in run.stamps ? run.stamps.context_warn : undefined;
  if (warned) {
    throw new HttpError(
      409,
      'context_limit',
      `this run's context reached ~${warned.tokens} tokens (warning at ${warned.threshold}): take no new task; ` +
        'finish and hand over the tasks you have, write the run summary and end the run (a fresh run continues)',
      { context_tokens: warned.tokens, threshold: warned.threshold },
    );
  }
  const d = runDeadline(repos, project, run);
  if (!d || d.min_minutes_for_new_task === 0) return;
  const left = Math.max(0, Math.floor((d.at - now) / 60_000));
  if (left >= d.min_minutes_for_new_task) return;
  throw new HttpError(
    409,
    'too_late_in_run',
    `${left} min left in this run (no new task with less than ${d.min_minutes_for_new_task} min): finish and hand ` +
      'over the tasks you have, write the run summary and end the run',
    { minutes_left: left, threshold: d.min_minutes_for_new_task },
  );
}

/**
 * 409 `finish_requested` when a run asked to "Finish and stop" (VM-1713) asks for a task it has not claimed (`taskId`;
 * null = `task next` found none of its own): it finishes the task it has and ends.
 */
export function checkFinishRequest(
  run: { task_ids: readonly string[]; stamps?: Partial<Pick<Run['stamps'], 'finish_request'>> | null } | undefined,
  taskId: string | null,
): void {
  if (!run) return;
  if (taskId !== null && run.task_ids.includes(taskId)) return;
  const finish = run.stamps && 'finish_request' in run.stamps ? run.stamps.finish_request : undefined;
  if (finish) {
    throw new HttpError(
      409,
      'finish_requested',
      `this run was asked to finish and stop (${finish.reason}): take no new task; ` +
        `${finish.task_key ? `finish ${finish.task_key}` : 'finish the task you have'} (tests, commit, push, ` +
        '`vibem task review` or a handoff), write the run summary and end the run',
      { requested_by: finish.actor, task_key: finish.task_key },
    );
  }
}
