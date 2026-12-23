/**
 * Mode choice at run start (SPEC §6.2) by `workflow.mode` (VM-1723):
 * - direct ({@link directChoice}, VM-1785): dev, then merge, then test, then the next dev phase; phases never overlap.
 *   The phase is read from the project's runs; nothing extra is stored.
 * - parallel ({@link parallelChoice}, VM-1786): no phases — the scheduler starts every mode as soon as its work is
 *   ready; the choice is what a start without a mode takes.
 * Both keep the forced-mode rule of {@link chooseMode} (a waiting merge task still goes first). Tasks in review that no
 * test run can take (VM-1540: behind a merge held for the owner's review, unmerged, waiting for a dependency) make no
 * test due: the choice says why test waits instead. A pending pre-merge gate (VM-1706, a hold task of
 * `merge.pre_gate`) makes a test due right after merges. The work cycle size went with VM-1786.
 */
import { type Config, type NextModeView, type Run, type ScheduledMode, type WorkMode } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TaskService } from '../tasks/service.js';
import { reviewCount } from '../tasks/design-review.js';
import {
  cycleState,
  devPhaseStart,
  isMergeHold,
  isReviewQueueFull,
  reviewQueueText,
  type CycleState,
  type ReviewQueue,
} from '../tasks/review-gate.js';
import { projectCycles } from '../tasks/cycles.js';
import { isVariantRun } from '../tasks/design-variants.js';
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
  /** The filling work cycle (VM-1606), shown by the next-mode view. */
  cycle: CycleState;
  /**
   * The review queue at `workflow.max_review_tasks` (VM-2126); null/absent below it or with the limit off. Dev is paused:
   * no dev run is chosen, and test runs start at once (direct: the dev phase closes as at `cycle.max_hours`).
   */
  reviewFull?: ReviewQueue | null;
}

/** A direct-mode phase (VM-1785). */
export type DirectPhase = NonNullable<NextModeView['phase']>;

export interface ModeChoice<M extends ScheduledMode = WorkMode> {
  /** A work mode; a side mode only for an explicit or task-implied start (`ModeChoice<ScheduledMode>`, VM-112). */
  mode: M | null;
  /** Why, in a few words (run event, `GET /projects/:id/next-mode`). */
  reason: string;
  /** The inputs of the choice (`GET /projects/:id/next-mode`). */
  inputs?: NextModeView['inputs'];
  /** The review-queue limit (VM-2126), when on. */
  review_queue?: NextModeView['review_queue'];
  /** `workflow.mode` direct (VM-1785): the current phase. */
  phase?: DirectPhase;
}

/** The project's runs as {@link directChoice} reads them. */
export interface DirectRuns {
  /** Active (queued, starting, running) work runs per mode. */
  active: { dev: number; merge: number; test: number };
  /** Mode of the work run started last (active or ended); null before the first. */
  last: WorkMode | null;
  /** Start of the current dev phase: the first dev run started after the last merge or test run; null without one. */
  devSince: string | null;
}

/**
 * The direct-mode rule (VM-1785, SPEC §6.2): dev, merge and test take turns and never overlap.
 * - A test or merge run is active: that phase runs alone (more test sessions are the scheduler's, nothing else starts).
 * - Dev runs are active: the dev phase. More dev runs (lanes) start while dev work is left and the phase is younger than
 *   `cycle.max_hours`; after that it waits for its runs.
 * - Nothing active: merge work first (leftovers the review handoff could not merge), then a pending pre-merge gate;
 *   after a dev phase that ended (no dev task left or `max_hours` reached) or after a merge phase the test phase; else
 *   dev, else test when only verification is left. A test phase is one batch of test runs: the next dev phase follows.
 */
export function directChoice(
  i: Pick<ModeInput, 'forced' | 'merge' | 'dev' | 'test' | 'preGates' | 'testHeld' | 'now' | 'reviewFull'>,
  runs: DirectRuns,
  maxHours: number,
): ModeChoice {
  const at = (current: DirectPhase['current'], devSince: string | null = null): DirectPhase => ({
    current,
    dev_since: devSince,
    max_hours: maxHours,
  });
  const choice = (mode: WorkMode | null, reason: string, phase: DirectPhase): ModeChoice => ({ mode, reason, phase });
  const forced = i.forced ? chooseMode({ ...emptyInput(i.now), ...i, cycle: EMPTY_CYCLE }) : null;
  const hours = runs.devSince ? (i.now - Date.parse(runs.devSince)) / 3_600_000 : 0;
  const expired = runs.devSince !== null && hours >= maxHours;
  // A full review queue (VM-2126) closes the dev phase at once: no further dev run, test follows.
  const full = i.reviewFull ? reviewQueueText(i.reviewFull) : null;
  const { active } = runs;
  if (active.test > 0) {
    const phase = at('test');
    return forced ? { ...forced, phase } : choice(null, `test phase: ${plural(active.test, 'test run')} active`, phase);
  }
  if (active.merge > 0) {
    const phase = at('merge');
    return forced
      ? { ...forced, phase }
      : choice(null, `merge phase: ${plural(active.merge, 'merge run')} active, then the test phase`, phase);
  }
  if (active.dev > 0) {
    const phase = at('dev', runs.devSince);
    if (forced) return { ...forced, phase };
    if (full) {
      return choice(
        null,
        `dev phase closed: ${full} (workflow.max_review_tasks): waits for ${plural(active.dev, 'dev run')}, then merge and test`,
        phase,
      );
    }
    if (expired) {
      return choice(
        null,
        `dev phase closed after ${Math.floor(hours)} h (max ${maxHours} h): waits for ${plural(active.dev, 'dev run')}, then merge and test`,
        phase,
      );
    }
    if (i.dev) return choice('dev', 'dev phase: more dev work', phase);
    return choice(null, `dev phase: waiting for ${plural(active.dev, 'dev run')}, then merge and test`, phase);
  }
  if (forced) return { ...forced, phase: at(forced.mode ?? 'idle', forced.mode === 'dev' ? runs.devSince : null) };
  const testOk = i.test && !i.testHeld;
  const held = i.test || !i.testHeld ? '' : `; test waits: ${i.testHeld}`;
  if (i.merge) return choice('merge', 'merge phase: a merge task is waiting', at('merge'));
  if ((i.preGates ?? 0) > 0) {
    return choice('test', `test phase: ${plural(i.preGates!, 'pre-merge gate')} waiting (held merges)`, at('test'));
  }
  if (testOk && full) return choice('test', `test phase: ${full} (workflow.max_review_tasks)`, at('test'));
  if (testOk && runs.last === 'merge') return choice('test', 'test phase: after the merge phase', at('test'));
  if (testOk && runs.last === 'dev' && (!i.dev || expired)) {
    const why = i.dev ? `the dev phase reached ${maxHours} h` : 'no dev task left';
    return choice('test', `test phase: ${why}`, at('test'));
  }
  if (i.dev && full) return choice(null, `dev paused: ${full} (workflow.max_review_tasks)${held}`, at('idle'));
  if (i.dev) {
    const continues = runs.last === 'dev' && runs.devSince !== null;
    return choice(
      'dev',
      continues
        ? `dev phase: next dev task (since ${Math.floor(hours)} h, max ${maxHours} h)`
        : 'dev phase: dev task ready',
      at('dev', continues ? runs.devSince : null),
    );
  }
  if (testOk) return choice('test', 'test phase: no dev task, tasks to verify', at('test'));
  return choice(null, `no work in any mode${held}`, at('idle'));
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
const EMPTY_CYCLE: CycleState = { max_hours: 1, in_progress: 0, review: 0, oldest_review_at: null };
const emptyInput = (now: number): Omit<ModeInput, 'cycle'> => ({
  forced: null,
  merge: false,
  dev: false,
  test: false,
  review: 0,
  devRunsSinceTest: 0,
  lastTestAt: null,
  untestedSince: null,
  now,
});

/**
 * A dev, merge or test run kept idle on a usage limit (VM-1677; `isLimitKept` without its soft-stopped ones): it is the
 * same run and keeps its tasks, so the project's own rules (direct phases, `max_dev_runs`, lanes, the pause drain)
 * count it as active; cluster and node slots do not until it resumes (VM-2035). Not while it steps aside for the other
 * provider (`stamps.limit_aside`, VM-2328).
 */
export function isKeptWorkRun(r: Pick<Run, 'status' | 'mode' | 'takeover' | 'stamps'>): boolean {
  return (
    r.status === 'idle' &&
    (r.mode === 'dev' || r.mode === 'merge' || r.mode === 'test') &&
    r.takeover !== true &&
    !r.stamps?.soft_stop &&
    !r.stamps?.limit_aside
  );
}

/** The project's runs for {@link directChoice} (runs listed newest first); kept runs count as active (VM-2035). */
export function directRuns(repos: Pick<Repositories, 'runs'>, projectId: string): DirectRuns {
  const work = repos.runs
    .list({ project_id: projectId })
    // Pipeline agent step runs (VM-1190) and design variant runs are no phase of the loop (VM-2036, VM-2302).
    .filter(
      (r) => (r.mode === 'dev' || r.mode === 'merge' || r.mode === 'test') && !r.pipeline_step && !isVariantRun(r),
    );
  const active = { dev: 0, merge: 0, test: 0 };
  for (const r of work) {
    if (r.status === 'queued' || r.status === 'starting' || r.status === 'running' || isKeptWorkRun(r)) {
      active[r.mode as WorkMode] += 1;
    }
  }
  return { active, last: (work[0]?.mode as WorkMode | undefined) ?? null, devSince: devPhaseStart(work) };
}

/**
 * The `workflow.mode` parallel rule (VM-1786, SPEC §6.2): no phases and no cycle — merge, test and dev runs run at
 * once, each as soon as its work is ready (the scheduler plans every mode up to its limit from the inputs). The chosen
 * mode is the one a start without a mode takes: a forced mode (a waiting merge still first, as in
 * {@link chooseMode}), else merge work, a pending pre-merge gate, tasks to verify, dev work.
 */
export function parallelChoice(i: Omit<ModeInput, 'cycle'>): ModeChoice {
  if (i.forced) return chooseMode({ ...i, cycle: EMPTY_CYCLE });
  if (i.merge) return { mode: 'merge', reason: 'a merge task is waiting' };
  const gates = i.preGates ?? 0;
  if (gates > 0) return { mode: 'test', reason: `${plural(gates, 'pre-merge gate')} waiting (held merges)` };
  const full = i.reviewFull ? `dev paused: ${reviewQueueText(i.reviewFull)} (workflow.max_review_tasks)` : null;
  if (i.test && !i.testHeld) return { mode: 'test', reason: full ? `tasks to verify; ${full}` : 'tasks to verify' };
  const held = i.testHeld ? `; test waits: ${i.testHeld}` : '';
  // A full review queue (VM-2126): no dev run starts, whatever dev work is ready.
  if (i.dev && full) return { mode: null, reason: `${full}${held}` };
  if (i.dev) return { mode: 'dev', reason: `dev task ready${held}` };
  return { mode: null, reason: `no work in any mode${held}` };
}

/**
 * The forced-mode rule of SPEC §6.2: a waiting merge task goes before a forced dev or test start, else the forced
 * mode; without one {@link parallelChoice}.
 */
export function chooseMode(i: ModeInput): ModeChoice {
  if (i.forced && i.forced !== 'merge' && i.merge) {
    return { mode: 'merge', reason: 'a merge task is waiting' };
  }
  if (i.forced) return { mode: i.forced, reason: `forced ${i.forced}` };
  return parallelChoice(i);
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
  config: Pick<Config, 'cycle'> & Partial<Pick<Config, 'workflow'>>,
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
  const limit = config.workflow?.max_review_tasks ?? 0;
  const full = isReviewQueueFull(input.cycle.review, limit);
  if (full) input.reviewFull = { review: input.cycle.review, limit };
  const preGates = deps.repos.tasks.list(projectId, { status: 'backlog' }).filter((t) => gateHoldRun(t)).length;
  if (preGates) input.preGates = preGates;
  // The review tasks no test run can take, each with why (VM-2175: VM-2168 sat 22 h behind a cancelled dependency and
  // run mode named none of it).
  let reviewSkipped: { key: string; reason: string }[] = [];
  if (input.review > 0 && !input.test && !preGates) {
    const held = heldReview(deps, projectId);
    input.testHeld = held.text;
    reviewSkipped = held.skipped;
  }
  const choice =
    config.workflow?.mode === 'parallel'
      ? parallelChoice(input)
      : directChoice(input, directRuns(deps.repos, projectId), config.cycle.max_hours);
  // No work: say what the ready dev tasks wait for (a device, a GPU, a dependency — VM-398), else it reads like an
  // empty backlog. Only then: the explanation costs a pass over the project's tasks.
  if (choice.mode === null && !input.merge && !input.dev && !input.test && choice.phase?.current !== 'dev') {
    const why = deps.tasks.next(projectId, 'dev', { explain: true }).reason;
    const blockers = why?.match(/^no actionable dev task[^:]*: (.+)$/s)?.[1];
    // Keep what the review tasks wait for (VM-2175): the dev blockers alone hid why nothing was tested.
    const held = input.testHeld ? `; test waits: ${input.testHeld}` : '';
    if (blockers) choice.reason = `no work in any mode; ready dev tasks wait: ${blockers}${held}`;
  }
  const cycles = projectCycles(deps.repos as never, projectId);
  return {
    ...choice,
    ...(cycles.filling || cycles.testing ? { cycles } : {}),
    ...(limit > 0 ? { review_queue: { review: input.cycle.review, limit, full } } : {}),
    inputs: {
      merge_work: input.merge,
      dev_work: input.dev,
      test_work: input.test,
      review: input.review,
      ...(input.testHeld ? { test_held: input.testHeld } : {}),
      ...(reviewSkipped.length ? { review_skipped: reviewSkipped.slice(0, REVIEW_SKIPPED_MAX) } : {}),
      ...(preGates ? { pre_gates: preGates } : {}),
      dev_runs_since_test: input.devRunsSinceTest,
      last_test_at: input.lastTestAt,
      untested_since: input.untestedSince,
      ever_tested: tested,
      cycle: input.cycle,
    },
  };
}

/** At most this many skipped review tasks are listed in `inputs.review_skipped` (VM-2175). */
const REVIEW_SKIPPED_MAX = 20;

/**
 * Why the project's tasks in review cannot be verified now (VM-1540), for a project with some in review and no test
 * work: the owner's merge reviews they wait for (hold tasks, VM-856), else the test selection's own blockers. `skipped`
 * names each review task the test selection passes over and why (VM-2175).
 */
export function heldReview(
  deps: { repos: Pick<Repositories, 'tasks'>; tasks: Pick<TaskService, 'next'> },
  projectId: string,
): { text: string; skipped: { key: string; reason: string }[] } {
  const holds = new Set<string>();
  const heldBy: { key: string; reason: string }[] = [];
  for (const t of deps.repos.tasks.list(projectId, { status: 'review' })) {
    for (const id of t.depends_on) {
      const dep = deps.repos.tasks.get(id);
      if (!isMergeHold(dep)) continue;
      holds.add(dep.key);
      heldBy.push({ key: t.key, reason: `${t.key} waits for the owner's merge review ${dep.key}` });
      break;
    }
  }
  if (holds.size > 0) {
    const keys = [...holds];
    return {
      text: `review tasks wait for the owner's merge review ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ` and ${keys.length - 5} more` : ''}`,
      skipped: heldBy,
    };
  }
  const explained = deps.tasks.next(projectId, 'test', { explain: true });
  const blockers = (explained.reason ?? '').match(/^no actionable test task[^:]*: (.+)$/s)?.[1];
  return {
    text: blockers ? `no task in review can be verified now: ${blockers}` : 'no task in review can be verified now',
    skipped: explained.skipped ?? [],
  };
}
