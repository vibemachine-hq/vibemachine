/**
 * Review-queue gate for dev runs (task VM-88): once a project's review queue reaches `alternation.test_review_threshold`
 * the scheduler's next run is a test run (SPEC §6.2), but a dev run already running would keep taking tasks and grow
 * the queue. So a dev run that already claimed a task may only finish its own tasks: `task next` and `task start` of a
 * new one answer 409 `review_queue_full`, and its prompt tells it to finish and end the run.
 * A task the run filed itself (`created_by` `run:<id>`, VM-881) counts as its own: a flaky test it found and fixed is
 * started and reviewed by that run instead of sitting in ready for another run to redo.
 */
import { resolveConfig, type ConfigOverrides, type Project, type Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { reviewCount } from './design-review.js';
import { HttpError } from '../errors.js';

export interface ReviewQueue {
  review: number;
  threshold: number;
}

/**
 * The project's review count and threshold when the queue is full and the gate is on (`alternation.review_gate`,
 * VM-305), else null.
 */
export function fullReviewQueue(
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'config' | 'inbox'>>,
  project: Project,
): ReviewQueue | null {
  let threshold: number;
  try {
    const { alternation } = resolveConfig({
      global: (repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    if (!alternation.review_gate) return null; // switched off: dev runs keep taking tasks (VM-305)
    threshold = alternation.test_review_threshold;
  } catch {
    return null; // an invalid config never blocks work
  }
  // Designs waiting for their review item (VM-218) are no test run's work: they do not fill the queue.
  const review = reviewCount(repos, project.id);
  return review >= threshold ? { review, threshold } : null;
}

/**
 * 409 `review_queue_full` when a dev run that already claimed a task asks for another one (`taskId` = the task it
 * wants; null = `task next` found none of its own). Its own tasks stay allowed, so the one in progress is finished.
 */
export function checkReviewGate(
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'config' | 'inbox'>>,
  project: Project,
  run: Pick<Run, 'id' | 'mode' | 'task_ids'> | undefined,
  taskId: string | null,
): void {
  if (!run || run.mode !== 'dev' || run.task_ids.length === 0) return;
  if (taskId !== null && isRunsOwnTask(repos, run, taskId)) return;
  const full = fullReviewQueue(repos, project);
  if (!full) return;
  throw new HttpError(
    409,
    'review_queue_full',
    `${full.review} tasks are in review (threshold ${full.threshold}): take no new task — finish the current one, ` +
      'write its handoff and end the run, so a test run verifies the queue',
    { review: full.review, threshold: full.threshold },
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
