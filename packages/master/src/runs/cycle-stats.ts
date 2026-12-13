/**
 * Work cycle measures (task VM-1600, proposal VM-1592 §2.1/§8): the baseline workflow v2 is judged against, computed
 * from stored runs and events over a window — no tables of its own. The definitions reproduce the proposal's §2.1:
 * - run-end merges count per merge event (a run with two repos merges twice), grouped by the run's mode and, for dev
 *   runs, main stream vs lane and the run's length (start to end) in buckets;
 * - review → verified runs from a task's last move into review to its `verify`; a rejection is any review → ready;
 * - a gate session fails when it ends `failed` or `lost`;
 * - tasks released after a failure are the `released` moves of a run that ended `failed` or `lost`.
 */
import type { CYCLE_LENGTH_BUCKETS } from '@vibem/shared';
import {
  OWNER_CHECK_VERIFIED_IN,
  type CycleStats,
  footprintOverlap,
  hotFiles,
  isHotPath,
  learnedGlobs,
  type MergedTask,
  mergedTaskOf,
  type RunMode,
  taskFootprint,
} from '@vibem/shared';
import type {
  CycleMergedTaskRow,
  CycleMergeRow,
  CycleOwnerCheckRow,
  CyclePerTaskRow,
  CyclePreGateRow,
  CycleRunRow,
  CycleTaskMoveRow,
  CycleStatsRepository,
} from '../db/repositories/cycle-stats.js';
import { LIMIT_WAIT_LOOKBACK_MS, limitedRuns } from './limited-runs.js';
import { percentile } from './memory-stats.js';

const DAY_MS = 86_400_000;
/** How far before the window a task's move into review is looked for (its verification falls in the window). */
export const REVIEW_LOOKBACK_DAYS = 30;
const FAILED = new Set(['failed', 'lost']);
const WORK_MODES: ReadonlySet<RunMode> = new Set(['dev', 'test', 'merge']);
const BUCKETS: readonly { bucket: (typeof CYCLE_LENGTH_BUCKETS)[number]; min: number; max: number | null }[] = [
  { bucket: '<20', min: 0, max: 20 },
  { bucket: '20-40', min: 20, max: 40 },
  { bucket: '40-80', min: 40, max: 80 },
  { bucket: '>80', min: 80, max: null },
];

const round = (n: number, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits;
const ratio = (part: number, whole: number) => (whole ? round(part / whole) : null);
const minutesOf = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 60_000;

/** Median, p75, p90 and max (nearest rank) of `values`, rounded; all null when empty. */
function spread(values: number[], digits = 2): CycleStats['merge_runs']['minutes'] {
  if (!values.length) return { median: null, p75: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: round(percentile(sorted, 50), digits),
    p75: round(percentile(sorted, 75), digits),
    p90: round(percentile(sorted, 90), digits),
    max: round(sorted.at(-1)!, digits),
  };
}

const runMinutes = (r: { started_at: string | null; ended_at: string | null }) =>
  r.started_at && r.ended_at ? minutesOf(r.started_at, r.ended_at) : null;

function mergeCount(rows: readonly CycleMergeRow[]) {
  const conflicts = rows.filter((r) => r.conflict).length;
  return { merges: rows.length, conflicts, rate: ratio(conflicts, rows.length) };
}

function runMergeStats(merges: readonly CycleMergeRow[]): CycleStats['run_merges'] {
  const groups = new Map<CycleStats['run_merges']['by_group'][number]['group'], CycleMergeRow[]>();
  const add = (g: CycleStats['run_merges']['by_group'][number]['group'], m: CycleMergeRow) =>
    groups.set(g, [...(groups.get(g) ?? []), m]);
  for (const m of merges) {
    if (m.mode === 'dev') {
      add('dev', m);
      add(m.lane_id ? 'dev_lane' : 'dev_main', m);
    } else if (m.mode === 'test' || m.mode === 'merge' || m.mode === 'research' || m.mode === 'design') {
      add(m.mode, m);
    }
  }
  const order = ['dev', 'dev_main', 'dev_lane', 'test', 'merge', 'research', 'design'] as const;
  const dev = merges.filter((m) => m.mode === 'dev');
  return {
    ...mergeCount(merges),
    by_group: order.filter((g) => groups.has(g)).map((group) => ({ group, ...mergeCount(groups.get(group)!) })),
    by_dev_length: BUCKETS.map(({ bucket, min, max }) => ({
      bucket,
      min_minutes: min,
      max_minutes: max,
      ...mergeCount(
        dev.filter((m) => {
          const len = runMinutes(m);
          return len !== null && len >= min && (max === null || len < max);
        }),
      ),
    })),
  };
}

function reviewStats(moves: readonly CycleTaskMoveRow[], since: string): CycleStats['review'] {
  const enteredReview = new Map<string, string>();
  const hours: number[] = [];
  let verified = 0;
  let rejected = 0;
  for (const m of moves) {
    const inWindow = m.ts >= since;
    if (m.action === 'verify') {
      if (!inWindow) continue;
      verified++;
      const at = enteredReview.get(m.task_id);
      if (at) hours.push(minutesOf(at, m.ts) / 60);
    } else if (m.to === 'review') {
      enteredReview.set(m.task_id, m.ts);
    } else if (m.from === 'review' && m.to === 'ready' && inWindow) {
      rejected++;
    }
  }
  return { verified, rejected, rejection_rate: ratio(rejected, verified + rejected), hours_to_verified: spread(hours) };
}

function devRunStats(runs: readonly CycleRunRow[]): CycleStats['dev_runs'] {
  const dev = runs.filter((r) => r.mode === 'dev');
  const tasks = dev.map((r) => r.tasks).sort((a, b) => a - b);
  const withContext = dev.filter((r) => r.context_tokens !== null && r.context_window);
  const share = (r: CycleRunRow) => r.context_tokens! / r.context_window!;
  const big = withContext.filter((r) => r.tasks >= 8).map(share);
  return {
    runs: dev.length,
    minutes: spread(
      dev.map(runMinutes).filter((m): m is number => m !== null),
      1,
    ),
    tasks_per_run: {
      mean: tasks.length ? round(tasks.reduce((a, b) => a + b, 0) / tasks.length, 2) : null,
      median: tasks.length ? percentile(tasks, 50) : null,
      max: tasks.length ? tasks.at(-1)! : null,
    },
    context_share: {
      runs: withContext.length,
      ...spread(withContext.map(share), 3),
      median_8_plus_tasks: big.length
        ? round(
            percentile(
              [...big].sort((a, b) => a - b),
              50,
            ),
          )
        : null,
    },
  };
}

/**
 * Per-task merges at review (VM-1605) and the fallback merge tasks beside them: both null while the window holds no
 * per-task merge (workflow v1 windows stay comparable). A merge counts per merged repo; a conflict is one 409 the run
 * resolved itself; `attempts_over_one` = tasks that conflicted at least once; latency = request to result, queue wait
 * included. Fallback merge tasks = run-end conflicts of dev runs (each files or reuses a merge task).
 */
function perTaskStats(
  rows: readonly CyclePerTaskRow[],
  merges: readonly CycleMergeRow[],
  perWeek: (n: number) => number,
): Pick<CycleStats, 'per_task_merges' | 'fallback_merge_tasks'> {
  if (!rows.length) return { per_task_merges: null, fallback_merge_tasks: null };
  const landed = rows.filter((r) => !r.conflict).reduce((n, r) => n + r.repos, 0);
  const conflicts = rows.filter((r) => r.conflict).length;
  const total = landed + conflicts;
  const fallback = merges.filter((m) => m.conflict && m.mode === 'dev').length;
  return {
    per_task_merges: {
      merges: total,
      conflicts,
      rate: ratio(conflicts, total),
      attempts_over_one: new Set(rows.filter((r) => r.conflict).map((r) => r.task_id)).size,
      latency_minutes: spread(
        rows.filter((r) => !r.conflict && r.waited_ms !== null).map((r) => r.waited_ms! / 60_000),
        2,
      ),
    },
    fallback_merge_tasks: { count: fallback, per_week: perWeek(fallback) },
  };
}

/**
 * Footprints (VM-1610, proposal §4.2): the hot files as of the window's end and, over the tasks merged per task in the
 * window, the footprint sources and predicted vs actual overlap of the pairs in progress at the same time (first start
 * → last merge) in different runs. A prediction uses what was known when the task started: learned from tasks merged
 * before it. Actual = both changed one non-hot file of one repo.
 */
export function footprintStats(window: CycleWindow, rows: readonly CycleMergedTaskRow[]): CycleStats['footprints'] {
  const all = rows.flatMap((row) => {
    const m = mergedTaskOf(row);
    return m ? [{ row, m }] : [];
  });
  const records: MergedTask[] = all.map((x) => x.m);
  const hot = hotFiles(records, { before: window.until });
  const inWindow = all.filter(({ m }) => m.at >= window.since && m.at < window.until);
  if (!inWindow.length) return { hot_files: hot, parallel: null };
  const sources = { paths: 0, text: 0, learned: 0, none: 0 };
  const items = inWindow.map(({ row, m }) => {
    const start = row.started_at && row.started_at < m.at ? row.started_at : m.at;
    const learned = () => learnedGlobs(row, records, { hot, before: start });
    const footprint = taskFootprint(row, { hot, learned });
    sources[footprint.source === null || footprint.source === 'lane' ? 'none' : footprint.source]++;
    const merges = Object.entries(row.merged);
    return {
      start,
      end: m.at,
      footprint,
      runs: new Set(merges.map(([, r]) => r.run_id).filter((id): id is string => !!id)),
      files: new Set(
        merges.flatMap(([repo, r]) => r.paths.filter((p) => !isHotPath(p, hot)).map((p) => `${repo}:${p}`)),
      ),
    };
  });
  let pairs = 0;
  let predicted = 0;
  let actual = 0;
  let both = 0;
  let without = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      if (!(a.start < b.end && b.start < a.end)) continue;
      if (!a.runs.size || !b.runs.size || [...a.runs].some((r) => b.runs.has(r))) continue;
      pairs++;
      if (!a.footprint.globs.length || !b.footprint.globs.length) without++;
      const p = footprintOverlap(a.footprint, b.footprint).length > 0;
      const x = [...a.files].some((f) => b.files.has(f));
      if (p) predicted++;
      if (x) actual++;
      if (p && x) both++;
    }
  }
  return {
    hot_files: hot,
    parallel: {
      tasks: items.length,
      sources,
      pairs,
      predicted,
      actual,
      both,
      missed: actual - both,
      false_alarms: predicted - both,
      without_footprint: without,
      precision: ratio(both, predicted),
      recall: ratio(both, actual),
    },
  };
}

export interface CycleWindow {
  since: string;
  until: string;
  days: number;
}

/** The window of `days` up to `until` (default: now). */
export function cycleWindow(days: number, until: string | undefined, now: number): CycleWindow {
  const end = until ? Date.parse(until) : now;
  return { since: new Date(end - days * DAY_MS).toISOString(), until: new Date(end).toISOString(), days };
}

/** The measures from the rows of one window (`moves` may start up to {@link REVIEW_LOOKBACK_DAYS} before it). */
export function cycleStats(
  window: CycleWindow,
  rows: {
    runs: readonly CycleRunRow[];
    merges: readonly CycleMergeRow[];
    moves: readonly CycleTaskMoveRow[];
    perTask?: readonly CyclePerTaskRow[];
    /** Tasks done in the window with their first start (VM-1607). */
    done?: readonly { started_at: string; done_at: string }[];
    /** Tasks with per-task merge records (VM-1610). */
    mergedTasks?: readonly CycleMergedTaskRow[];
    /** Owner checks answered in the window (VM-1662). */
    ownerChecks?: readonly CycleOwnerCheckRow[];
    /** Pre-merge gate holds pending or settled in the window (VM-1700). */
    preGates?: readonly CyclePreGateRow[];
  },
): CycleStats {
  const { runs, merges, moves } = rows;
  const perWeek = (n: number) => round((n * 7) / window.days, 1);
  const merge = runs.filter((r) => r.mode === 'merge');
  const gate = runs.filter((r) => r.mode === 'test' && r.test_role === 'gate');
  const gateFailed = gate.filter((r) => FAILED.has(r.status)).length;
  const failedRuns = runs.filter((r) => WORK_MODES.has(r.mode) && FAILED.has(r.status)).length;
  const released = moves.filter(
    (m) => m.ts >= window.since && m.action === 'released' && m.run_status !== null && FAILED.has(m.run_status),
  ).length;
  return {
    window: { since: window.since, until: window.until, days: window.days },
    runs: {
      dev: runs.filter((r) => r.mode === 'dev').length,
      dev_lane: runs.filter((r) => r.mode === 'dev' && r.lane_id).length,
      test: runs.filter((r) => r.mode === 'test').length,
      merge: merge.length,
    },
    merge_runs: {
      count: merge.length,
      per_week: perWeek(merge.length),
      minutes: spread(
        merge.map(runMinutes).filter((m): m is number => m !== null),
        1,
      ),
      tasks_per_run: merge.length ? round(merge.reduce((a, r) => a + r.tasks, 0) / merge.length, 2) : null,
    },
    run_merges: runMergeStats(merges),
    review: reviewStats(moves, window.since),
    dev_runs: devRunStats(runs),
    gate_sessions: { sessions: gate.length, failed: gateFailed, failed_per_week: perWeek(gateFailed) },
    released_after_failure: { failed_runs: failedRuns, tasks: released, per_failed_run: ratio(released, failedRuns) },
    ...perTaskStats(rows.perTask ?? [], merges, perWeek),
    // First start → done of the tasks done in the window (VM-1607); null without such tasks.
    cycle_time_hours: rows.done?.length
      ? spread(
          rows.done.map((t) => minutesOf(t.started_at, t.done_at) / 60),
          2,
        )
      : null,
    // Recorded by a later workflow v2 task: null until then.
    dev_idle_minutes: null,
    owner_checks: ownerCheckStats(rows.ownerChecks ?? []),
    pre_merge_gates: preGateStats(rows.preGates ?? [], window),
    footprints: footprintStats(window, rows.mergedTasks ?? []),
  };
}

/**
 * Pre-merge gates (VM-1700): results reported in the window (`gates` = passed + failed), the holds the owner's card
 * settled instead (`overridden`), the holds pending at the window's end, and how long the settled ones held their
 * merges (hold → result, minutes; total and spread).
 */
export function preGateStats(rows: readonly CyclePreGateRow[], window: CycleWindow): CycleStats['pre_merge_gates'] {
  const settled = rows.filter((r) => r.state !== 'pending' && r.settled_at !== null);
  const passed = settled.filter((r) => r.state === 'passed').length;
  const failed = settled.filter((r) => r.state === 'failed').length;
  const held = settled.map((r) => Math.max(0, minutesOf(r.held_at, r.settled_at!)));
  return {
    gates: passed + failed,
    passed,
    failed,
    overridden: settled.length - passed - failed,
    pending: rows.filter((r) => r.state === 'pending' && r.held_at < window.until).length,
    held_minutes_total: round(
      held.reduce((a, b) => a + b, 0),
      1,
    ),
    held_minutes: spread(held, 1),
  };
}

/** Owner checks answered failed, overall and by where the run checked them first (VM-1662). */
export function ownerCheckStats(rows: readonly CycleOwnerCheckRow[]): CycleStats['owner_checks'] {
  type Place = CycleStats['owner_checks']['by_verified_in'][number]['verified_in'];
  const places = new Map<Place, { answered: number; failed: number }>();
  for (const r of rows) {
    const place: Place = (OWNER_CHECK_VERIFIED_IN as readonly string[]).includes(r.verified_in ?? '')
      ? (r.verified_in as Place)
      : 'unknown';
    const p = places.get(place) ?? { answered: 0, failed: 0 };
    p.answered += 1;
    if (r.failed) p.failed += 1;
    places.set(place, p);
  }
  const failed = rows.filter((r) => r.failed).length;
  return {
    answered: rows.length,
    failed,
    failed_rate: ratio(failed, rows.length),
    by_verified_in: [...OWNER_CHECK_VERIFIED_IN, 'unknown' as const]
      .filter((v) => places.has(v))
      .map((v) => ({ verified_in: v, ...places.get(v)! })),
  };
}

/** `GET /projects/:id/cycle/stats`: reads the window's rows and computes the measures. */
export function projectCycleStats(
  repo: CycleStatsRepository,
  projectId: string,
  opts: { days: number; until?: string | undefined; now: number },
): CycleStats {
  const window = cycleWindow(opts.days, opts.until, opts.now);
  const lookback = new Date(Date.parse(window.since) - REVIEW_LOOKBACK_DAYS * DAY_MS).toISOString();
  const waitsFrom = new Date(Date.parse(window.since) - LIMIT_WAIT_LOOKBACK_MS).toISOString();
  const stats = cycleStats(window, {
    runs: repo.endedRuns(projectId, window.since, window.until),
    merges: repo.runMerges(projectId, window.since, window.until),
    moves: repo.taskMoves(projectId, lookback, window.until),
    perTask: repo.perTaskMerges(projectId, window.since, window.until),
    done: repo.doneTasks(projectId, window.since, window.until),
    mergedTasks: repo.mergedTasks(projectId),
    ownerChecks: repo.ownerChecks(projectId, window.since, window.until),
    preGates: repo.preGates(projectId, window.since, window.until),
  });
  return {
    ...stats,
    limited_runs: limitedRuns(
      window,
      {
        runs: repo.limitedRunRows(projectId, window.since, window.until),
        waits: repo.limitWaitRows(projectId, waitsFrom, window.until),
      },
      opts.now,
    ),
  };
}
