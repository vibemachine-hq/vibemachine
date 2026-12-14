/**
 * Work cycle measures (task VM-1600, proposal VM-1592 §2.1/§8): `GET /projects/:id/cycle/stats` and
 * `vibem cycle stats`. Computed from stored runs and events over a window; rates are fractions 0–1 (null when
 * nothing was counted), durations in minutes or hours as named. Measures of later workflow v2 tasks are present
 * and null until those tasks record what they need.
 */
import { z } from 'zod';
import { Timestamp } from './common.js';
import { LimitedRuns } from './limited-runs.js';
import { OWNER_CHECK_VERIFIED_IN } from './owner-check.js';
import { named } from './registry.js';

/** Merges and how many of them conflicted. */
const MergeCount = z.object({
  merges: z.int(),
  conflicts: z.int(),
  /** conflicts / merges; null without merges. */
  rate: z.number().nullable(),
});

/** Nearest-rank percentiles of a set of values; null fields when the set is empty. */
const Spread = z.object({
  median: z.number().nullable(),
  p75: z.number().nullable(),
  p90: z.number().nullable(),
  max: z.number().nullable(),
});

export const CYCLE_MERGE_GROUPS = ['dev', 'dev_main', 'dev_lane', 'test', 'merge', 'research', 'design'] as const;
export const CYCLE_LENGTH_BUCKETS = ['<20', '20-40', '40-80', '>80'] as const;

export const CycleStats = named(
  'CycleStats',
  z.object({
    /** The window `[since, until)`: runs by their end, events by their time. */
    window: z.object({ since: Timestamp, until: Timestamp, days: z.number() }),
    /** Work runs that ended in the window, by mode; `dev_lane` = dev runs of a parallel lane (part of `dev`). */
    runs: z.object({ dev: z.int(), dev_lane: z.int(), test: z.int(), merge: z.int() }),
    /** Merge runs (mode `merge`) that ended in the window. */
    merge_runs: z.object({
      count: z.int(),
      /** count × 7 / days. */
      per_week: z.number(),
      /** Start to end. */
      minutes: Spread,
      /** Mean tasks a merge run held. */
      tasks_per_run: z.number().nullable(),
    }),
    /**
     * Run-end merges of a run branch (`run.merged`, `run.merge_conflict` of a known run; branch cleanups excluded):
     * overall, per run group (`dev_main` = dev runs of the main stream, `dev_lane` = of a lane; groups without
     * merges left out) and, for dev runs, per run length bucket in minutes (start to end).
     */
    run_merges: MergeCount.extend({
      by_group: z.array(MergeCount.extend({ group: z.enum(CYCLE_MERGE_GROUPS) })),
      by_dev_length: z.array(
        MergeCount.extend({
          bucket: z.enum(CYCLE_LENGTH_BUCKETS),
          /** Inclusive lower and exclusive upper bound in minutes; null = open. */
          min_minutes: z.int(),
          max_minutes: z.int().nullable(),
        }),
      ),
    }),
    /** Test verdicts in the window: review → verified (`verify`) and back to ready (rejections, any reason). */
    review: z.object({
      verified: z.int(),
      rejected: z.int(),
      /** rejected / (verified + rejected). */
      rejection_rate: z.number().nullable(),
      /** From the task's last move into review to its verification. */
      hours_to_verified: Spread,
    }),
    /** Dev runs that ended in the window. */
    dev_runs: z.object({
      runs: z.int(),
      /** Start to end; runs that never started are left out. */
      minutes: Spread,
      tasks_per_run: z.object({ mean: z.number().nullable(), median: z.number().nullable(), max: z.int().nullable() }),
      /** context_tokens / context_window at the end, of the runs that reported both. */
      context_share: Spread.extend({
        runs: z.int(),
        /** Median of the runs that held 8 tasks or more. */
        median_8_plus_tasks: z.number().nullable(),
      }),
    }),
    /** Gate sessions of test passes (`test_role = gate`) that ended in the window; failed = ended failed or lost. */
    gate_sessions: z.object({ sessions: z.int(), failed: z.int(), failed_per_week: z.number() }),
    /** Tasks sent back to ready because their run ended failed or lost (in progress or unmerged review). */
    released_after_failure: z.object({
      /** Work runs (dev, test, merge) that ended failed or lost in the window. */
      failed_runs: z.int(),
      tasks: z.int(),
      /** tasks / failed_runs. */
      per_failed_run: z.number().nullable(),
    }),
    /** Per-task merges at review handoff (workflow v2): attempts and latency. Null until recorded. */
    per_task_merges: MergeCount.extend({ attempts_over_one: z.int(), latency_minutes: Spread }).nullable(),
    /** Merge tasks filed when a per-task merge could not be resolved (workflow v2). Null until recorded. */
    fallback_merge_tasks: z.object({ count: z.int(), per_week: z.number() }).nullable(),
    /** First start → done of tasks done in the window (workflow v2). Null until recorded. */
    cycle_time_hours: Spread.nullable(),
    /** Minutes dev work waited on a full cycle with no test pass running (workflow v2). Null until recorded. */
    dev_idle_minutes: z.number().nullable(),
    /**
     * Owner checks (`owner_task` items of `vibem task wait-owner`) answered in the window (VM-1662): how many the owner
     * answered `failed` — the measure of "verify it in the run first" (proposal VM-1597 §3.8: under 5 %) — overall
     * and by where the run checked them first (`unknown` = made before the evidence was required). Other answers
     * (expired, other options) are not counted.
     */
    owner_checks: z.object({
      answered: z.int(),
      failed: z.int(),
      /** failed / answered; null without answers. */
      failed_rate: z.number().nullable(),
      by_verified_in: z.array(
        z.object({
          verified_in: z.enum([...OWNER_CHECK_VERIFIED_IN, 'unknown']),
          answered: z.int(),
          failed: z.int(),
        }),
      ),
    }),
    /**
     * Pre-merge gates (VM-1700, `merge.pre_gate`): results reported in the window (`gates` = passed + failed), holds
     * the owner's card settled instead (`overridden`: merged or declined without a result), holds still pending, and
     * how long the settled holds kept their merges back (hold → settled, minutes). Holds made before VM-1700 carry no
     * record and are not counted.
     */
    pre_merge_gates: z.object({
      gates: z.int(),
      passed: z.int(),
      failed: z.int(),
      overridden: z.int(),
      pending: z.int(),
      held_minutes_total: z.number(),
      held_minutes: Spread,
    }),
    /**
     * Task footprints of automatic parallelism (VM-1610, proposal VM-1592 §4.2): the hot files as of the window's end
     * and how well footprints predicted the overlap of tasks worked on in parallel.
     */
    footprints: z.object({
      /** Never part of a footprint: the fixed list plus files more than 30 % of the last 100 merged tasks changed. */
      hot_files: z.array(z.string()),
      /**
       * Tasks merged per task in the window: where their footprint came from (task paths, text, learned or none;
       * lane globs are not kept per task and not counted) and, for each pair of them that were in progress at the
       * same time in different runs (first start → last merge), predicted overlap (their footprints overlap; learned
       * from tasks merged before each started) vs actual overlap (both changed one non-hot file of one repo). Null
       * without per-task merges in the window.
       */
      parallel: z
        .object({
          tasks: z.int(),
          sources: z.object({ paths: z.int(), text: z.int(), learned: z.int(), none: z.int() }),
          pairs: z.int(),
          predicted: z.int(),
          actual: z.int(),
          /** Predicted and actual. */
          both: z.int(),
          /** Actual, not predicted (the filter would have let them run together). */
          missed: z.int(),
          /** Predicted, not actual (the filter would have kept them apart for nothing). */
          false_alarms: z.int(),
          /** Pairs where at least one task had no footprint. */
          without_footprint: z.int(),
          /** both / predicted; null without predictions. */
          precision: z.number().nullable(),
          /** both / actual; null without actual overlaps. */
          recall: z.number().nullable(),
        })
        .nullable(),
    }),
    /**
     * Work runs of the project that ended `limited` in the window and the time its kept sessions waited on a usage
     * limit, per day, per week and per account (VM-1811). Optional: masters before it do not send it.
     */
    limited_runs: LimitedRuns.optional(),
  }),
  'Work cycle measures of a project over a window (task VM-1600)',
);
export type CycleStats = z.infer<typeof CycleStats>;

/** States of a stored work cycle (task VM-1607, proposal VM-1592 §4.5). */
export const CYCLE_STATES = ['filling', 'full', 'testing', 'done'] as const;
export const CycleStateName = z.enum(CYCLE_STATES);
export type CycleStateName = z.infer<typeof CycleStateName>;

/**
 * A stored work cycle (task VM-1607): a numbered batch of tasks dev runs take and one test pass verifies. `filling`
 * (dev takes tasks into it) → `full` (closed when a test pass starts; before VM-1786 also at `size` tasks) →
 * `testing` (a test pass verifies it) → `done`. `size` 0 = no size (cycles opened since VM-1786).
 */
export const Cycle = named(
  'Cycle',
  z.object({
    id: z.string(),
    project_id: z.string(),
    seq: z.int().min(1),
    state: CycleStateName,
    size: z.int().min(0),
    opened_at: Timestamp,
    full_at: Timestamp.nullable(),
    test_started_at: Timestamp.nullable(),
    done_at: Timestamp.nullable(),
    /** Why it closed before reaching `size` (`max_hours`, `no_dev_work`, `pause`); null when it filled up. */
    closed_by: z.string().nullable(),
  }),
);
export type Cycle = z.infer<typeof Cycle>;

/** A cycle with the states of its tasks (`GET /projects/:id/cycle`, VM-1607). */
export const CycleView = named(
  'CycleView',
  Cycle.extend({
    tasks: z.object({
      in_progress: z.int().min(0),
      review: z.int().min(0),
      /** verified or done */
      verified: z.int().min(0),
      total: z.int().min(0),
    }),
  }),
);
export type CycleView = z.infer<typeof CycleView>;

/** `GET /projects/:id/cycle` (VM-1607): the filling cycle and the one a test pass verifies (or waits to). */
export const ProjectCycles = named(
  'ProjectCycles',
  z.object({ filling: CycleView.nullable(), testing: CycleView.nullable() }),
);
export type ProjectCycles = z.infer<typeof ProjectCycles>;

/** Fewest verdicts on both sides before the scorecard compares two profiles (VM-1659). */
export const SCORECARD_MIN_VERDICTS = 30;

/**
 * One profile (mode × model × effort) of the model scorecard (VM-1659): its ended runs in the window, failed runs, the
 * median cost, the median share of the account's measured 5 h window a run took, and how its work was judged.
 * Verdicts: for test runs the tasks they verified or rejected; for the other modes the reviews of tasks they handed
 * over (each verdict counts for the run whose review it judged). `reopened`: verified tasks reopened later.
 */
export const ModelScore = z.object({
  mode: z.string(),
  model: z.string(),
  effort: z.string(),
  runs: z.int(),
  failed: z.int(),
  median_cost_usd: z.number().nullable(),
  /** Median of cost / the account's measured 5 h capacity; null when no run's account has a measured capacity. */
  window_share: z.number().nullable(),
  verdicts: z.int(),
  rejected: z.int(),
  /** rejected / verdicts; null without verdicts. */
  rejection_rate: z.number().nullable(),
  reopened: z.int(),
  /** reopened / (verdicts − rejected); null without verified tasks. */
  reopen_rate: z.number().nullable(),
});
export type ModelScore = z.infer<typeof ModelScore>;

/** A cheaper profile whose work is judged like a dearer one's over enough verdicts (VM-1659). */
export const ModelFinding = z.object({
  mode: z.string(),
  cheaper: z.object({ model: z.string(), effort: z.string() }),
  reference: z.object({ model: z.string(), effort: z.string() }),
  /** Verdicts of the cheaper profile (the reference has at least as many as the minimum). */
  verdicts: z.int(),
  /** cheaper median cost / reference median cost. */
  cost_ratio: z.number(),
  text: z.string(),
});
export type ModelFinding = z.infer<typeof ModelFinding>;

export const ModelScorecard = named(
  'ModelScorecard',
  z.object({
    since: Timestamp,
    until: Timestamp,
    days: z.number(),
    min_verdicts: z.int(),
    rows: z.array(ModelScore),
    findings: z.array(ModelFinding),
  }),
  'Model scorecard per mode × model × effort (VM-1659)',
);
export type ModelScorecard = z.infer<typeof ModelScorecard>;
