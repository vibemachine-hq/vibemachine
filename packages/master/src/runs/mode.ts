/**
 * Mode choice at run start (SPEC §6.2; mode choice v2 since VM-1606, proposal VM-1592 §4.5): `merge` when a merge task
 * is actionable → the owner's forced mode (`vibem run start --mode …`, once) → `test` when a work cycle is ready to
 * test: full (`cycle.size` tasks in progress or review) with nothing in progress, closed early because its oldest
 * review task waited `cycle.max_hours`, or no dev work left → `dev` while the cycle has room and a dev task is
 * actionable → nothing. The cycle is computed from task states (`tasks/review-gate.ts`); nothing extra is stored.
 * Tasks in review that no test run can take (VM-1540: behind a merge held for the owner's review, unmerged, waiting
 * for a dependency) make no test due: the choice says why test waits instead. A pending pre-merge gate (VM-1706, a
 * hold task of `merge.pre_gate`) makes a test due right after merges: its branches and review tasks wait for it.
 */
import { type Config, type NextModeView, type ScheduledMode, type WorkMode } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TaskService } from '../tasks/service.js';
import { reviewCount } from '../tasks/design-review.js';
import { cycleState, isMergeHold, type CycleState } from '../tasks/review-gate.js';
import { projectCycles } from '../tasks/cycles.js';
import { gateHoldRun } from './merge.js';

export interface ModeInput {
  /** Explicit mode of this start (the owner's one-time force); null = choose. */
  forced: WorkMode | null;
  /** Actionable work per mode (`tasks.next`): merge tasks, dev tasks, review/test tasks. */
  merge: boolean;
  dev: boolean;
  test: boolean;
  /** Tasks in `review`. */
  review: number;
  /** Pending pre-merge gates (VM-1706): hold tasks a test run settles; absent = none. */
  preGates?: number;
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
  /** The filling work cycle (VM-1606). */
  cycle: CycleState;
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
  if (!i.merge && (i.preGates ?? 0) > 0) {
    const n = i.preGates!;
    return { mode: 'test', reason: `${n} pre-merge gate${n === 1 ? '' : 's'} waiting (held merges)` };
  }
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
  const c = i.cycle;
  const filled = c.in_progress + c.review;
  // A cycle ready to test (VM-1606) — not when every task in review waits for something a test run cannot do
  // (VM-1540): such a run would end at once.
  if (!i.testHeld && i.test) {
    if (c.room <= 0 && c.in_progress === 0) {
      return { mode: 'test', reason: `cycle full (${filled}/${c.size} tasks), nothing in progress` };
    }
    // Closed early: counted from the oldest task in review, so untested work is never older than max_hours.
    if (c.oldest_review_at) {
      const hours = (i.now - Date.parse(c.oldest_review_at)) / 3_600_000;
      if (hours >= c.max_hours) {
        return {
          mode: 'test',
          reason: `cycle closed: the oldest review task waits ${Math.floor(hours)} h (max ${c.max_hours} h)`,
        };
      }
    }
    if (!i.dev) return { mode: 'test', reason: 'no dev task, tasks to verify' };
  }
  if (i.dev && c.room > 0) return { mode: 'dev', reason: `dev task ready (cycle room ${c.room} of ${c.size})` };
  if (i.dev) {
    const waiting = c.in_progress
      ? `: waiting for ${c.in_progress} task${c.in_progress === 1 ? '' : 's'} in progress`
      : ', waiting for a test pass';
    return { mode: null, reason: `cycle full (${filled}/${c.size} tasks)${waiting}` };
  }
  if (i.test) return { mode: 'test', reason: 'no dev task, tasks to verify' };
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
    repos: Pick<Repositories, 'runs' | 'tasks'> & Partial<Pick<Repositories, 'inbox' | 'cycleStats'>>;
    tasks: Pick<TaskService, 'next'>;
  },
  projectId: string,
  config: Pick<Config, 'cycle'>,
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
    cycle: cycleState(deps.repos, projectId, config.cycle),
  };
  const preGates = deps.repos.tasks.list(projectId, { status: 'backlog' }).filter((t) => gateHoldRun(t)).length;
  if (preGates) input.preGates = preGates;
  if (input.review > 0 && !input.test && !preGates) input.testHeld = heldReview(deps, projectId);
  const choice = chooseMode(input);
  // No work: say what the ready dev tasks wait for (a device, a GPU, a dependency — VM-398), else it reads like an
  // empty backlog. Only then: the explanation costs a pass over the project's tasks.
  if (choice.mode === null && !input.merge && !input.dev && !input.test) {
    const why = deps.tasks.next(projectId, 'dev', { explain: true }).reason;
    const blockers = why?.match(/^no actionable dev task[^:]*: (.+)$/s)?.[1];
    if (blockers) choice.reason = `no work in any mode; ready dev tasks wait: ${blockers}`;
  }
  const cycles = projectCycles(deps.repos as never, projectId);
  return {
    ...choice,
    ...(cycles.filling || cycles.testing ? { cycles } : {}),
    inputs: {
      merge_work: input.merge,
      dev_work: input.dev,
      test_work: input.test,
      review: input.review,
      ...(input.testHeld ? { test_held: input.testHeld } : {}),
      ...(preGates ? { pre_gates: preGates } : {}),
      dev_runs_since_test: input.devRunsSinceTest,
      last_test_at: input.lastTestAt,
      untested_since: input.untestedSince,
      ever_tested: tested,
      cycle: input.cycle,
    },
  };
}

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
