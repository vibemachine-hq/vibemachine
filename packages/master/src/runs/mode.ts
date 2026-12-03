/**
 * Mode choice at run start (SPEC §6.2, task 47): `merge` when a merge task is actionable → the owner's forced mode
 * (`vibem run start --mode …`, once) → `test` when it is due (≥ `test_review_threshold` tasks in review, every
 * `test_every_runs` dev runs when that count trigger is set, or `test_max_hours` since the last test with dev runs
 * since) or when there is only test
 * work → `dev` when a dev task is actionable → nothing (no work in any mode). The counters come from the run history;
 * nothing extra is stored.
 */
import type { Config, NextModeView, ScheduledMode, WorkMode } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TaskService } from '../tasks/service.js';
import { reviewCount } from '../tasks/design-review.js';

export interface ModeInput {
  /** Explicit mode of this start (the owner's one-time force); null = choose. */
  forced: WorkMode | null;
  /** Actionable work per mode (`tasks.next`): merge tasks, dev tasks, review/test tasks. */
  merge: boolean;
  dev: boolean;
  test: boolean;
  /** Tasks in `review`. */
  review: number;
  /** Dev runs that started after the last test run started (all of them when no test ran yet). */
  devRunsSinceTest: number;
  /** Start of the last test run (else of the first dev run since; null without either). */
  lastTestAt: string | null;
  now: number;
  alternation: Config['alternation'];
}

export interface ModeChoice<M extends ScheduledMode = WorkMode> {
  /** A work mode; a side mode only for an explicit or task-implied start (`ModeChoice<ScheduledMode>`, VM-112). */
  mode: M | null;
  /** Why, in a few words (run event, `GET /projects/:id/next-mode`). */
  reason: string;
  /** The inputs of the choice (`GET /projects/:id/next-mode`). */
  inputs?: NextModeView['inputs'];
}

/** The pure rule table of SPEC §6.2. */
export function chooseMode(i: ModeInput): ModeChoice {
  if (i.merge && i.forced !== 'merge') return { mode: 'merge', reason: 'a merge task is waiting' };
  if (i.forced) return { mode: i.forced, reason: `forced ${i.forced}` };
  const a = i.alternation;
  // Something to test: tasks in review/test tasks, or dev runs since the last test (the suites run anyway).
  if (i.test || i.devRunsSinceTest > 0) {
    if (i.review >= a.test_review_threshold) {
      return { mode: 'test', reason: `${i.review} tasks in review (threshold ${a.test_review_threshold})` };
    }
    // The count trigger is off by default (task 532): tiny dev runs must not each be followed by a test run.
    if (a.test_every_runs !== null && i.devRunsSinceTest >= a.test_every_runs) {
      return {
        mode: 'test',
        reason: `${i.devRunsSinceTest} dev runs since the last test (every ${a.test_every_runs})`,
      };
    }
    if (i.devRunsSinceTest > 0 && i.lastTestAt) {
      const hours = (i.now - Date.parse(i.lastTestAt)) / 3_600_000;
      if (hours >= a.test_max_hours) {
        return {
          mode: 'test',
          reason: `${Math.floor(hours)} h since the last test (max ${a.test_max_hours} h)`,
        };
      }
    }
  }
  if (!i.dev && i.test) return { mode: 'test', reason: 'no dev task, tasks to verify' };
  if (i.dev) return { mode: 'dev', reason: 'dev task ready' };
  return { mode: null, reason: 'no work in any mode' };
}

/** Run history counters of a project for {@link chooseMode}. */
export function runCounters(
  repos: Pick<Repositories, 'runs'>,
  projectId: string,
): Pick<ModeInput, 'devRunsSinceTest' | 'lastTestAt'> & { tested: boolean } {
  const started = (r: { started_at: string | null }) => r.started_at !== null;
  const lastTest = repos.runs.list({ project_id: projectId, mode: 'test' }).find(started);
  const dev = repos.runs
    .list({ project_id: projectId, mode: 'dev', ...(lastTest ? { since: lastTest.created_at } : {}) })
    .filter((r) => started(r) && (!lastTest || r.started_at! > lastTest.started_at!));
  const firstDev = dev.at(-1);
  return {
    devRunsSinceTest: dev.length,
    lastTestAt: lastTest?.started_at ?? firstDev?.started_at ?? null,
    tested: lastTest !== undefined,
  };
}

/** {@link chooseMode} over a project's tasks and runs. */
export function selectMode(
  deps: {
    repos: Pick<Repositories, 'runs' | 'tasks'> & Partial<Pick<Repositories, 'inbox'>>;
    tasks: Pick<TaskService, 'next'>;
  },
  projectId: string,
  config: Pick<Config, 'alternation'>,
  forced: WorkMode | null,
  now: number,
): ModeChoice {
  const has = (mode: WorkMode) => deps.tasks.next(projectId, mode).task !== null;
  const { tested, ...counters } = runCounters(deps.repos, projectId);
  const input: ModeInput = {
    forced,
    merge: has('merge'),
    dev: has('dev'),
    test: has('test'),
    review: reviewCount(deps.repos, projectId),
    ...counters,
    now,
    alternation: config.alternation,
  };
  return {
    ...chooseMode(input),
    inputs: {
      merge_work: input.merge,
      dev_work: input.dev,
      test_work: input.test,
      review: input.review,
      dev_runs_since_test: input.devRunsSinceTest,
      last_test_at: input.lastTestAt,
      ever_tested: tested,
      alternation: config.alternation,
    },
  };
}
