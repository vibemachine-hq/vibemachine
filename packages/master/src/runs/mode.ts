/**
 * Mode choice at run start (SPEC §6.2, task 47): `merge` when a merge task is actionable → the owner's forced mode
 * (`vibem run start --mode …`, once) → `test` when it is due (≥ `test_review_threshold` tasks in review, or
 * `test_max_hours` after the oldest untested dev run ended — VM-771: untested work is never older than that, not "a
 * test every n hours of wall clock") or when there is only test
 * work → `dev` when a dev task is actionable → nothing (no work in any mode). The counters come from the run history;
 * nothing extra is stored. Tasks in review that no test run can take (VM-1540: behind a merge held for the owner's
 * review, unmerged, waiting for a dependency) make no test due: the choice says why test waits instead.
 */
import { type Config, type NextModeView, type ScheduledMode, type Task, type WorkMode } from '@vibem/shared';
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
  /**
   * Why no task in review can be verified now although some are (VM-1540: a held merge, an unmerged branch, a pending
   * dependency); set only then. Test is not due on the counters while it is set.
   */
  testHeld?: string | null;
  /**
   * Dev runs that ended after the last test run started (all ended ones when no test ran yet). A dev run still running
   * has produced nothing to test yet and does not count (VM-771).
   */
  devRunsSinceTest: number;
  /** Start of the last test run (else of the first dev run since; null without either). */
  lastTestAt: string | null;
  /** When the oldest of those dev runs ended: the age of the oldest untested work (VM-771); null without one. */
  untestedSince: string | null;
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
  if (i.forced && i.forced !== 'merge' && i.merge) {
    return { mode: 'merge', reason: 'a merge task is waiting' };
  }
  if (i.forced) return { mode: i.forced, reason: `forced ${i.forced}` };
  return chooseOpen(i);
}

/** {@link chooseMode} without a forced mode. */
function chooseOpen(i: ModeInput): ModeChoice {
  const choice = chooseUnheld(i);
  // VM-1540: say why the tasks in review are not verified (`vibem run scheduler`, the next-mode view).
  if (!i.testHeld || choice.mode === 'test') return choice;
  return { ...choice, reason: `${choice.reason}; test waits: ${i.testHeld}` };
}

function chooseUnheld(i: ModeInput): ModeChoice {
  if (i.merge) return { mode: 'merge', reason: 'a merge task is waiting' };
  const a = i.alternation;
  // Something to test: tasks in review/test tasks, or dev runs since the last test (the suites run anyway) — not when
  // every task in review waits for something a test run cannot do (VM-1540): such a run would end at once.
  if (!i.testHeld && (i.test || i.devRunsSinceTest > 0)) {
    if (i.review >= a.test_review_threshold) {
      return { mode: 'test', reason: `${i.review} tasks in review (threshold ${a.test_review_threshold})` };
    }
    // Counted from the oldest untested work, not the last test (VM-771): after an idle gap the first dev run does not
    // make a test due at once.
    if (i.devRunsSinceTest > 0 && i.untestedSince) {
      const hours = (i.now - Date.parse(i.untestedSince)) / 3_600_000;
      if (hours >= a.test_max_hours) {
        return {
          mode: 'test',
          reason: `oldest untested run ended ${Math.floor(hours)} h ago (max ${a.test_max_hours} h)`,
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
): Pick<ModeInput, 'devRunsSinceTest' | 'lastTestAt' | 'untestedSince'> & { tested: boolean } {
  const started = (r: { started_at: string | null }) => r.started_at !== null;
  const lastTest = repos.runs.list({ project_id: projectId, mode: 'test' }).find(started);
  const since = repos.runs
    .list({ project_id: projectId, mode: 'dev', ...(lastTest ? { since: lastTest.created_at } : {}) })
    .filter(started);
  // Untested work: dev runs that ended after the last test started (VM-771); running ones have nothing to test yet.
  const ended = since.filter((r) => r.ended_at !== null && (!lastTest || r.ended_at > lastTest.started_at!));
  const firstDev = since.filter((r) => !lastTest || r.started_at! > lastTest.started_at!).at(-1);
  const oldest = ended.reduce<string | null>((m, r) => (m === null || r.ended_at! < m ? r.ended_at : m), null);
  return {
    devRunsSinceTest: ended.length,
    lastTestAt: lastTest?.started_at ?? firstDev?.started_at ?? null,
    untestedSince: oldest,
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
  if (input.review > 0 && !input.test) input.testHeld = heldReview(deps, projectId);
  const choice = chooseMode(input);
  // No work: say what the ready dev tasks wait for (a device, a GPU, a dependency — VM-398), else it reads like an
  // empty backlog. Only then: the explanation costs a pass over the project's tasks.
  if (choice.mode === null && !input.merge && !input.dev && !input.test) {
    const why = deps.tasks.next(projectId, 'dev', { explain: true }).reason;
    const blockers = why?.match(/^no actionable dev task[^:]*: (.+)$/s)?.[1];
    if (blockers) choice.reason = `no work in any mode; ready dev tasks wait: ${blockers}`;
  }
  return {
    ...choice,
    inputs: {
      merge_work: input.merge,
      dev_work: input.dev,
      test_work: input.test,
      review: input.review,
      ...(input.testHeld ? { test_held: input.testHeld } : {}),
      dev_runs_since_test: input.devRunsSinceTest,
      last_test_at: input.lastTestAt,
      untested_since: input.untestedSince,
      ever_tested: tested,
      alternation: config.alternation,
    },
  };
}

/** Open hold tasks of merges held for the owner's review (VM-856): type merge, labelled `untrusted`. */
const isMergeHold = (t: Task | undefined): t is Task =>
  !!t && t.type === 'merge' && t.labels.includes('untrusted') && !['done', 'cancelled'].includes(t.status);

/**
 * Why the project's tasks in review cannot be verified now (VM-1540), for a project with some in review and no test
 * work: the owner's merge reviews they wait for (hold tasks, VM-856), else the test selection's own blockers.
 */
export function heldReview(
  deps: { repos: Pick<Repositories, 'tasks'>; tasks: Pick<TaskService, 'next'> },
  projectId: string,
): string {
  const holds = new Set<string>();
  for (const t of deps.repos.tasks.list(projectId, { status: 'review' })) {
    for (const id of t.depends_on) {
      const dep = deps.repos.tasks.get(id);
      if (isMergeHold(dep)) holds.add(dep.key);
    }
  }
  if (holds.size > 0) {
    const keys = [...holds];
    return `review tasks wait for the owner's merge review ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ` and ${keys.length - 5} more` : ''}`;
  }
  const why = deps.tasks.next(projectId, 'test', { explain: true }).reason ?? '';
  const blockers = why.match(/^no actionable test task[^:]*: (.+)$/s)?.[1];
  return blockers ? `no task in review can be verified now: ${blockers}` : 'no task in review can be verified now';
}
