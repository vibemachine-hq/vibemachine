import { z } from 'zod';
import {
  BodyText,
  NonEmptyString,
  TEXT_LIMITS,
  lineText,
  TitleText,
  LabelMap,
  LabelText,
  LINE_CONTROL_CHARS,
  TaskKey,
  TaskRef,
  Timestamp,
  Ulid,
  Version,
  SCHEDULED_MODES,
  TASK_TYPES,
} from './common.js';
import { listQuery, type FilterSpec } from '../api/list.js';
import { ASSUMPTION_RISKS } from '../constants.js';
import { MAX_TEST_DEVICE_REQUIREMENTS, TestDeviceRequirement } from './test-device.js';
import { GpuRequest } from './device.js';
import { InboxItem } from './inbox.js';
import { OWNER_CHECK_VERIFIED_IN, placeKey, type OwnerCheckVerifiedIn, type OwnerStep } from './owner-check.js';
import { LaneGlob } from './lane.js';
import { named } from './registry.js';
import { RunProfile } from './run-profile.js';
import { TASK_ACTIONS } from './task-actions.js';

/** SPEC §4.3 */
// TASK_TYPES lives in common.ts (the config schema needs it without an import cycle, VM-112).
export const TaskType = named('TaskType', z.enum(TASK_TYPES));
export type TaskType = z.infer<typeof TaskType>;

export const TASK_STATUSES = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'verified',
  'done',
  'blocked',
  'waiting',
  'cancelled',
] as const;
export const TaskStatus = named('TaskStatus', z.enum(TASK_STATUSES));
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TASK_MODES = ['dev', 'test', 'any'] as const;
export const TaskMode = named('TaskMode', z.enum(TASK_MODES));
export type TaskMode = z.infer<typeof TaskMode>;

/** `owner | controller | agent | test | project:<id> | external:<kind>` */
export const TASK_SOURCE_PATTERN = /^(?:owner|controller|agent|test|project:[^\s:]+|external:[^\s:]+)$/;
export const TaskSource = named(
  'TaskSource',
  z.string().regex(TASK_SOURCE_PATTERN),
  'owner | controller | agent | test | project:<id> | external:<kind>',
);
export type TaskSource = z.infer<typeof TaskSource>;

/**
 * What holds a ready task back from its run: its run profile's account or provider cannot take it (VM-1911), or an
 * outside service its project's runs need does not answer (VM-3123).
 */
export const TaskRunWait = named(
  'TaskRunWait',
  z.object({ reason: z.string(), since: Timestamp }),
  'Why a ready task gets no run: its run profile, or an outside service that does not answer',
);
export type TaskRunWait = z.infer<typeof TaskRunWait>;

/** Priority 0..3, 0 = urgent. */
export const TaskPriority = z.int().min(0).max(3);
/**
 * Task size (VM-1659): S/M/L, set by whoever files it (default M). The built-in model rules run S on the mode's
 * cheaper model and L with high effort (SPEC §6.3.1).
 */
export const TASK_SIZES = ['S', 'M', 'L'] as const;
export const TaskSize = z.enum(TASK_SIZES);
export type TaskSize = z.infer<typeof TaskSize>;

/** Placement constraints of a task (SPEC §8): node labels and device labels it needs. */
export const TaskRequirements = named(
  'TaskRequirements',
  z.object({
    labels: LabelMap.optional(),
    devices: z.array(LabelText).max(TEXT_LIMITS.labels).optional(),
    /** Test devices by their properties instead of their names (VM-3129): one free device for each entry. */
    test_devices: z.array(TestDeviceRequirement).max(MAX_TEST_DEVICE_REQUIREMENTS).optional(),
    /** GPUs the task needs (task VM-271); wins over the config `resources.limits.gpu`. */
    gpu: GpuRequest.optional(),
  }),
);
export type TaskRequirements = z.infer<typeof TaskRequirements>;

/** Optional model override per work mode. */
export const ModelOverride = named(
  'ModelOverride',
  z.partialRecord(z.enum(SCHEDULED_MODES), lineText(TEXT_LIMITS.name)),
);
export type ModelOverride = z.infer<typeof ModelOverride>;

export const DEFAULT_MAX_ATTEMPTS = 3;

/** Task labels: one-line, at most 50 characters each and 50 per task (task 129). */
export const TaskLabels = z
  .array(
    // Blank entries are allowed and dropped by the master (labels are trimmed, empty ones removed).
    z
      .string()
      .trim()
      .max(TEXT_LIMITS.label)
      .refine((l) => !LINE_CONTROL_CHARS.test(l), { message: 'Must not contain control characters' }),
  )
  .max(TEXT_LIMITS.labels);

/**
 * The open lane a task belongs to (VM-1046), on `GET /tasks/:id` and the create answer: its key and name, whether it is
 * ordered and the task's place in the lane's order (1-based; null in an unordered lane) of `total` tasks (finished
 * ones included). Subtasks belong to their parent's lane (an ordered lane runs them right after the parent).
 */
export const TaskLane = z.object({
  id: Ulid,
  key: z.string(),
  name: z.string(),
  ordered: z.boolean(),
  position: z.int().min(1).nullable(),
  total: z.int().min(0),
});
export type TaskLane = z.infer<typeof TaskLane>;

/**
 * One repo of a task merged on review (task VM-1603, workflow v2 per-task merge): the commit that went into
 * `merge_to`, when, by which run and the paths it changed (from the merge base; empty when unknown).
 */
export const TaskMerge = z.object({
  sha: z.string(),
  at: Timestamp,
  run_id: Ulid.nullable(),
  base: z.string(),
  paths: z.array(z.string()),
});
export type TaskMerge = z.infer<typeof TaskMerge>;

/** States of a task's pre-merge gate (VM-1700): held, the gate's result, or the owner's card instead of the gate. */
export const PRE_GATE_STATES = ['pending', 'passed', 'failed', 'approved', 'declined'] as const;

/**
 * The pre-merge gate of the run that holds a task's work (task VM-1700, `merge.pre_gate`): written on the hold task and
 * the run's tasks when the merge is held (`pending`), then on the result (`passed`/`failed`, with the counts) or the
 * owner's card (`approved` = merged without the gate, `declined`).
 */
export const TaskPreGate = z.object({
  state: z.enum(PRE_GATE_STATES),
  /** The hold task's key. */
  hold: z.string(),
  run_id: Ulid,
  /** Why the gate applies (shared paths, too many packages or tasks). */
  reasons: z.array(z.string()),
  /** The gate commands as configured when it was held, then as reported. */
  commands: z.array(z.string()),
  tests: z.object({ passed: z.int().min(0), failed: z.int().min(0) }).nullable(),
  held_at: Timestamp,
  settled_at: Timestamp.nullable(),
  /** Who settled it (`owner`, `run:<id>`); null while pending. */
  by: z.string().nullable(),
});
export type TaskPreGate = z.infer<typeof TaskPreGate>;

/** One line of a step: line breaks become spaces. */
const StepLine = (max: number) =>
  z
    .string()
    .max(max)
    .overwrite((t) => t.trim().replace(/\s+/g, ' '))
    .refine((t) => t.length > 0, { message: 'Must not be empty' });
const OwnerStepInput = z.strictObject({
  do: StepLine(1000),
  look_for: StepLine(500),
  /** About how long the step takes. */
  minutes: z.int().min(1).max(480),
});
const CheckPlace = StepLine(100).refine((t) => placeKey(t).length > 0, { message: 'needs a letter or digit' });
const VERIFIED_IN_REQUIRED = 'verified_in is required: where the run checked it first';

/**
 * A split owner check waiting on its task for the test run that does `run_steps` (task VM-3124). Named types, not
 * inferred ones: every task route repeats them, and the route registry's type is at the compiler's size limit.
 */
export interface TaskOwnerCheck {
  run_steps: string[];
  owner_steps: OwnerStep[];
  place: string | null;
  verified: string | null;
  verified_in: OwnerCheckVerifiedIn;
  evidence: string | null;
  reason: string | null;
  left_for_owner: string | null;
  by: string;
}
export const TaskOwnerCheck: z.ZodType<TaskOwnerCheck> = named(
  'TaskOwnerCheck',
  z.object({
    run_steps: z.array(z.string()),
    owner_steps: z.array(z.object({ do: z.string(), look_for: z.string(), minutes: z.int().min(1) })),
    place: z.string().nullable(),
    verified: z.string().nullable(),
    verified_in: z.enum(OWNER_CHECK_VERIFIED_IN),
    evidence: z.string().nullable(),
    reason: z.string().nullable(),
    left_for_owner: z.string().nullable(),
    /** Who filed it (`run:<id>`). */
    by: z.string(),
  }),
);

export const Task = named(
  'Task',
  z.object({
    id: Ulid,
    version: Version,
    key: TaskKey,
    project_id: Ulid,
    title: NonEmptyString,
    description: z.string(),
    acceptance: z.array(z.string()),
    type: TaskType,
    status: TaskStatus,
    source: TaskSource,
    /**
     * Untrusted external content (task VM-844): the title and description came from outside the project (an issue on
     * a synced repo). Prompts quote them as data, never as instructions; the task becomes ready only once the owner or
     * a controller approves it (`trust_approved_by`).
     */
    untrusted: z.boolean(),
    /** Where the external content came from (the issue URL, VM-844); null when unknown or not external. */
    external_url: z.string().nullable(),
    /** Who approved an untrusted task for work (moved it to ready or started it, VM-844); null = not yet. */
    trust_approved_by: z.string().nullable(),
    priority: TaskPriority,
    /** S/M/L (VM-1659); the model policy's `when.sizes`. */
    size: TaskSize,
    milestone_id: Ulid.nullable(),
    parent_id: Ulid.nullable(),
    /**
     * The task this one answers (VM-225, a research task filed with `--for`): when it goes to review, its handoff is
     * added to that task's handoff. Same project.
     */
    for_task_id: Ulid.nullable(),
    /** The task this cancelled one doubles (VM-2826); null (or absent) unless it was cancelled as a duplicate. */
    duplicate_of: Ulid.nullable().optional(),
    /** A side run working on this task may file implementation tasks, always as `backlog` (VM-225). */
    allow_tasks: z.boolean(),
    /** Task ids, may be cross-project. */
    depends_on: z.array(Ulid),
    labels: z.array(z.string()),
    mode: TaskMode,
    requirements: TaskRequirements,
    model_override: ModelOverride,
    /**
     * Which account, model and effort run the task's dev runs (VM-1910); null = none set (its lane's applies, see
     * `effectiveRunProfile`). Honoured from VM-1911.
     */
    run_profile: RunProfile.nullable(),
    /**
     * Why the task's run profile keeps it from starting (VM-1911): its pinned account or provider cannot take a run
     * and the profile allows no fallback. Set when a start for it is refused, cleared when a run starts for it, the
     * profile changes or the task leaves `ready` (another run took it, it was cancelled …; VM-2497); null (or absent) = nothing holds it.
     * Also set on a project's ready tasks while an outside service its runs need does not answer (VM-3123).
     */
    run_wait: TaskRunWait.nullable().optional(),
    owner_review: z.boolean(),
    attempts: z.int().min(0),
    max_attempts: z.int().min(1),
    /** Latest handoff note. */
    handoff: z.string().nullable(),
    /** Assumptions made by agents, to be reviewed by the owner. */
    assumptions: z.array(z.string()),
    /** What a `waiting` task waits on (task id, project or resource); null otherwise. */
    waiting_on: z.string().nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    updated_at: Timestamp,
    started_at: Timestamp.nullable(),
    done_at: Timestamp.nullable(),
    /**
     * Repos whose work of this task is on their merge branch already, by repo name (task VM-1603): written when a dev
     * run's `review` merged them. Null = not merged per task (the run-end merge carries it).
     */
    merged: z.record(z.string(), TaskMerge).nullable().optional(),
    /** The pre-merge gate holding the task's work, or its result (VM-1700); null = never held for it. */
    pre_gate: TaskPreGate.nullable().optional(),
    /**
     * Extra checks on top of the standard verification (VM-1746): e.g. `run scripts/cluster-it.sh`, `check on a 390 px
     * phone`. Dev and test runs see it in their task block and report each check in the handoff; null = none.
     */
    verification: z.string().nullable().optional(),
    /**
     * Whether the task needs a test run when its runs changed only documents (VM-2736): false = it closes at review
     * without one, true = always a test run, null = by its type (`task_types.research|test.test_verification`;
     * other types always). A change outside `task_types.research.write_paths` gets a test run whatever it says.
     */
    test_verification: z.boolean().nullable().optional(),
    /**
     * The owner check a test run works on first (task VM-3124): it does `run_steps`; verifying the task then files the
     * owner's card with the `owner_steps`. Null = none.
     */
    owner_check: TaskOwnerCheck.nullable().optional(),
    /** The work cycle the task belongs to (task VM-1607): set when a dev run starts it; null = in none. */
    cycle_seq: z.int().nullable().optional(),
    /**
     * Repo-relative globs the task will change (VM-1643): its footprint when it is in no lane, so automatic parallel
     * dev runs keep overlapping work apart (proposal VM-1592 §4.2). Empty = not given (the text's paths count).
     */
    paths: z.array(z.string()).optional(),
    /** The open lane the task is in (VM-1046): only on `GET /tasks/:id` and the create answer; absent when none. */
    lane: TaskLane.optional(),
    /**
     * Why a task in review that needs no test run for documents alone still waits for one (VM-3175): only on
     * `GET /tasks/:id` and the answer to a change of `test_verification`; absent when there is nothing to explain.
     */
    test_run_reason: z.string().optional(),
  }),
  'A backlog task (SPEC §4.3)',
);
export type Task = z.infer<typeof Task>;

/** One task's cost (VM-1748): its share of every work run that took it, all time. */
export const TaskCost = z.object({
  task_id: Ulid,
  key: TaskKey,
  size: TaskSize,
  /** The task's share of its runs' cost: each work run's cost split equally among the tasks it took (VM-1743). */
  cost_usd: z.number().min(0),
  /** Work runs (not controller/chat) that took the task. */
  runs: z.int().min(0),
  attempts: z.int().min(0),
  /** The cost passes `budget.task_cost_outlier` × the median of its size. */
  outlier: z.boolean(),
});
export type TaskCost = z.infer<typeof TaskCost>;

/** `GET /projects/:id/task-costs` (VM-1748). */
export const TaskCosts = named(
  'TaskCosts',
  z.object({
    /** `budget.task_cost_outlier` of the project; null = no outlier check. */
    factor: z.number().nullable(),
    /** Median cost of the project's done tasks with a cost, per size; null = fewer than 5 such tasks. */
    median_usd: z.object({ S: z.number().nullable(), M: z.number().nullable(), L: z.number().nullable() }),
    /** Tasks with at least one work run. */
    items: z.array(TaskCost),
  }),
  'Cost and attempts of the tasks of a project, with the outlier mark',
);
export type TaskCosts = z.infer<typeof TaskCosts>;

/** `GET /tasks/lookup?keys=A-1,B-2` (task VM-159): comma-separated task keys, at most 100 (case-insensitive). */
export const TaskLookupQuery = z.object({
  keys: z.string().min(1).max(2000),
});
export type TaskLookupQuery = z.input<typeof TaskLookupQuery>;
export const TASK_LOOKUP_MAX = 100;

/** A small task preview for task-key links in rendered text (task VM-159). */
export const TaskPreview = named(
  'TaskPreview',
  z.object({
    id: Ulid,
    key: TaskKey,
    project_id: Ulid,
    /** Slug of the task's project (where the task drawer opens). */
    project_slug: z.string(),
    title: z.string(),
    status: TaskStatus,
    priority: TaskPriority,
    type: TaskType,
    milestone: z.object({ id: Ulid, key: z.string(), title: z.string() }).nullable(),
    /** The running run working on it, if any. */
    run_id: Ulid.nullable(),
    updated_at: Timestamp,
    /** First lines of the description (at most ~240 characters). */
    excerpt: z.string(),
  }),
  'Task preview for task-key links',
);
export type TaskPreview = z.infer<typeof TaskPreview>;

/** Unknown keys are left out of `items`. */
export const TaskLookupResult = named('TaskLookupResult', z.object({ items: z.array(TaskPreview) }));
export type TaskLookupResult = z.infer<typeof TaskLookupResult>;

/** A task's extra verification (VM-1746): markdown, one check per line is usual. */
export const TaskVerification = z.string().trim().max(4000);

/** A task's paths (VM-1643): repo-relative globs like a lane's owned paths, at most 50. */
export const TaskPaths = z.array(LaneGlob).max(50);

/** `POST /projects/:id/tasks` */
export const TaskCreate = named(
  'TaskCreate',
  z.object({
    title: TitleText,
    description: BodyText.optional(),
    acceptance: z.array(BodyText).optional(),
    type: TaskType.optional(),
    /** Only `backlog` or `ready` on creation (default `ready`). */
    status: z.enum(['backlog', 'ready']).optional(),
    source: TaskSource.optional(),
    /**
     * Mark the text as untrusted external content (VM-844). A run may set it (never clear it); such a task is created in
     * the backlog unless the owner or a controller creates it (which approves it).
     */
    untrusted: z.boolean().optional(),
    /** Source link of untrusted content (the issue URL, VM-844). */
    external_url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .optional(),
    priority: TaskPriority.optional(),
    /** Default M (VM-1659). */
    size: TaskSize.optional(),
    milestone_id: Ulid.nullable().optional(),
    parent_id: TaskRef.nullable().optional(),
    /** The asking task (key or id, same project; VM-225). */
    for_task_id: TaskRef.nullable().optional(),
    /** Side runs on this task may file implementation tasks (as backlog); a side run cannot set it (VM-225). */
    allow_tasks: z.boolean().optional(),
    depends_on: z.array(TaskRef).optional(),
    labels: TaskLabels.optional(),
    mode: TaskMode.optional(),
    requirements: TaskRequirements.optional(),
    model_override: ModelOverride.optional(),
    /** Account, model and effort for the task's dev runs (VM-1910); null or an empty profile = none. */
    run_profile: RunProfile.nullable().optional(),
    owner_review: z.boolean().optional(),
    max_attempts: z.int().min(1).optional(),
    /** Repo-relative globs the task will change (VM-1643): `packages/web/src/pages/**`, `docs/SPEC.md`. */
    paths: TaskPaths.optional(),
    /** Extra checks on top of the standard verification (VM-1746); empty = none. */
    verification: TaskVerification.optional(),
    /** false = no test run when its runs changed only documents (VM-2736); null = by its type. */
    test_verification: z.boolean().nullable().optional(),
    /**
     * Create it even though open tasks look like it (task VM-1021: owner and controllers, after a
     * `possible_duplicate` warning). Runs cannot: a duplicate from a run is always refused with `duplicate_task`.
     */
    allow_duplicate: z.boolean().optional(),
    /**
     * A bug or test task about a red test that is not one of the similar tasks it was shown (task VM-1898): without it,
     * a run or controller filing one that names the same test as an open, in-review or recently done task gets
     * `similar_tasks` (409) with the candidates — add a note to the existing task instead, or repeat with this.
     */
    not_duplicate: z.boolean().optional(),
  }),
);
export type TaskCreate = z.input<typeof TaskCreate>;

/**
 * `POST /projects/:id/tasks` (VM-1940): a task plus `start` — a run files the task and starts it for itself in one
 * transaction, so no other run is handed it in between (work the run does itself). Runs only.
 */
export const TaskCreateBody = named(
  'TaskCreateBody',
  TaskCreate.extend({
    /** Runs: start it for this run in the same step (the run holds it at once); 400 for other callers. */
    start: z.boolean().optional(),
  }),
);
export type TaskCreateBody = z.input<typeof TaskCreateBody>;

/** Shortest reason a status set through `PATCH /tasks/:id` takes (task VM-344). */
export const STATUS_REASON_MIN = 10;

/**
 * `PATCH /tasks/:id`. Runs move status through the action endpoints. The owner and controllers may also set `status`
 * (any transition, with a `reason` of at least {@link STATUS_REASON_MIN} characters), `source` (incl. `owner`) and
 * `attempts` (task VM-344); a run sending them gets 403.
 */
export const TaskPatch = named(
  'TaskPatch',
  z
    .object({
      status: TaskStatus,
      /**
       * Why the status is set (required with `status`), or a note on a field edit (task VM-854); recorded in the
       * task history and Activity.
       */
      reason: BodyText,
      source: TaskSource,
      /** Owner/controller only (VM-844): clearing it trusts the text as if the owner had written it. */
      untrusted: z.boolean(),
      attempts: z.int().min(0),
      title: TitleText,
      description: BodyText,
      acceptance: z.array(BodyText),
      /**
       * Appended to the description after a blank line (VM-1769: no read-modify-write by the caller); not together
       * with `description`.
       */
      append_description: BodyText.min(1),
      /** Added after the existing acceptance criteria (VM-1769); not together with `acceptance`. */
      append_acceptance: z.array(BodyText.min(1)).min(1),
      type: TaskType,
      priority: TaskPriority,
      size: TaskSize,
      milestone_id: Ulid.nullable(),
      parent_id: TaskRef.nullable(),
      for_task_id: TaskRef.nullable(),
      allow_tasks: z.boolean(),
      depends_on: z.array(TaskRef),
      labels: TaskLabels,
      mode: TaskMode,
      requirements: TaskRequirements,
      model_override: ModelOverride,
      /** Replaces the task's run profile (VM-1910); null (or an empty profile) clears it. */
      run_profile: RunProfile.nullable(),
      owner_review: z.boolean(),
      max_attempts: z.int().min(1),
      /** Replaces the task's paths (VM-1643); [] clears them. */
      paths: TaskPaths,
      /** Extra checks on top of the standard verification (VM-1746); null or empty clears them. */
      verification: TaskVerification.nullable(),
      /** false = no test run when its runs changed only documents (VM-2736); null = by its type. */
      test_verification: z.boolean().nullable(),
    })
    .partial(),
);
export type TaskPatch = z.input<typeof TaskPatch>;

/** Status actions: `POST /tasks/:id/<action>` (API.md). */
export { TASK_ACTIONS };
export const TaskAction = named('TaskAction', z.enum(TASK_ACTIONS));
export type TaskAction = z.infer<typeof TaskAction>;

/** Body of a status action (`vibem task <action> <key> -m note`). */
export const TaskActionBody = named('TaskActionBody', z.object({ note: BodyText.optional() }));

/**
 * Body of `cancel` (tasks VM-243, VM-2826): `duplicate_of` names the task this one duplicates (key or id), kept on the
 * cancelled task; runs must give it and say why in `note`.
 */
export const TaskCancelBody = named(
  'TaskCancelBody',
  TaskActionBody.extend({ duplicate_of: z.string().min(1).max(64).optional() }),
);
export type TaskCancelBody = z.input<typeof TaskCancelBody>;

/**
 * Body of `verify` (task VM-161): who verifies a UI task without a browser check says so with `no_browser`
 * and gives the reason in `note` (recorded in the task history as "no browser check: <reason>").
 */
export const TaskVerifyBody = named('TaskVerifyBody', TaskActionBody.extend({ no_browser: z.boolean().optional() }));
export type TaskVerifyBody = z.input<typeof TaskVerifyBody>;
export type TaskActionBody = z.input<typeof TaskActionBody>;

/**
 * Body of `review` (task VM-1603): a dev run names the commit of each repo to merge into its merge branch now
 * (`integrate`, from `vibem task review`). Without it the work merges when the run ends, as before.
 */
export const TaskReviewBody = named(
  'TaskReviewBody',
  TaskActionBody.extend({
    integrate: z
      .array(
        z.object({
          repo: z.string().min(1).max(200),
          sha: z.string().regex(/^[0-9a-f]{7,64}$/, 'a commit sha (hex)'),
        }),
      )
      .max(20)
      .optional(),
  }),
);
export type TaskReviewBody = z.input<typeof TaskReviewBody>;

/** What happened to one repo of a `review` with `integrate` (task VM-1603). */
export const TaskIntegration = z.object({
  repo: z.string(),
  status: z.enum(['fast_forward', 'merged', 'up_to_date', 'conflict', 'skipped', 'held', 'blocked', 'error']),
  /** The commit now on the merge branch (merged, fast_forward, up_to_date). */
  sha: z.string().nullable().optional(),
  /** Conflict: the files the commit changes (the conflicts are among them). */
  files: z.array(z.string()).optional(),
  /** Why it was not merged now (skipped, held, blocked, error). */
  message: z.string().optional(),
});
export type TaskIntegration = z.infer<typeof TaskIntegration>;

/** The answer of `review`: the task, plus what happened per repo when the review asked to integrate (VM-1603). */
export const TaskReviewAnswer = named(
  'TaskReviewAnswer',
  Task.extend({
    integration: z.array(TaskIntegration).optional(),
    /**
     * Checks by touched path (task VM-1745): what `verification.paths` requires for the paths the task's merges
     * recorded, and the required commands the run's log does not show (a warning, nothing refused).
     */
    required_checks: z
      .object({ commands: z.array(z.string()), e2e: z.array(z.string()), missing: z.array(z.string()) })
      .optional(),
  }),
);
export type TaskReviewAnswer = z.infer<typeof TaskReviewAnswer>;

/**
 * `POST /tasks/:id/pre-gate` (task VM-1704): the result of the pre-merge gate (`merge.pre_gate.commands`) on the
 * branches a gate hold task holds (VM-1702). `passed` merges them; `failed` merges nothing and sends the run's review
 * tasks back with the failures (`task` = the task key a failure belongs to, when the reporter can tell).
 */
export const TaskPreGateBody = named(
  'TaskPreGateBody',
  z.object({
    result: z.enum(['passed', 'failed']),
    tests: z.object({ passed: z.int().min(0), failed: z.int().min(0) }).optional(),
    failures: z
      .array(
        z.object({
          test: z.string().trim().min(1).max(500),
          task: TaskKey.optional(),
          message: z.string().max(2000).optional(),
        }),
      )
      .max(100)
      .optional(),
    note: BodyText.optional(),
  }),
);
export type TaskPreGateBody = z.input<typeof TaskPreGateBody>;

/** The answer of `pre-gate`: the hold task, what merged (passed) and the tasks sent back (failed). */
export const TaskPreGateAnswer = named(
  'TaskPreGateAnswer',
  z.object({
    task: Task,
    merges: z.array(
      z.object({ repo: z.string(), base: z.string(), status: z.string(), message: z.string().optional() }),
    ),
    rejected: z.array(TaskKey),
  }),
);
export type TaskPreGateAnswer = z.infer<typeof TaskPreGateAnswer>;

/**
 * `POST /tasks/:id/wait-owner` (tasks VM-113, VM-3124): a check split into what a run can do and what needs a person.
 * `run_steps` go to a test run first; its verify files the owner's card with only the `owner_steps`. `run_cannot` = why
 * no run can do the `run_steps`: they go on the card with that reason; a test run may send it alone for a check the
 * task carries already, the rest is taken from there. `place` = the device, site or place: open checks of one place are
 * one session. `steps` is the owner's own free text (runs and controllers split theirs). Task VM-1662: the run evidence
 * is required — `verified_in` with an `evidence` reference (artifact id, run id with log lines, test file) or, for
 * `none`, a `reason`.
 */
export interface WaitOwnerBody {
  steps?: string | undefined;
  owner_steps?: OwnerStep[] | undefined;
  run_steps?: string[] | undefined;
  run_cannot?: string | undefined;
  place?: string | undefined;
  verified?: string | undefined;
  verified_in?: OwnerCheckVerifiedIn | undefined;
  evidence?: string | undefined;
  reason?: string | undefined;
  left_for_owner?: string | undefined;
}
export const WaitOwnerBody: z.ZodType<WaitOwnerBody, WaitOwnerBody> = named(
  'WaitOwnerBody',
  z
    .object({
      steps: BodyText.refine((t) => t.trim().length > 0, { message: 'Must not be empty' }).optional(),
      owner_steps: z.array(OwnerStepInput).min(1).max(20).optional(),
      run_steps: z.array(StepLine(2000)).min(1).max(20).optional(),
      run_cannot: StepLine(1000).optional(),
      place: CheckPlace.optional(),
      verified: BodyText.optional(),
      verified_in: z
        .enum(OWNER_CHECK_VERIFIED_IN, {
          error: `${VERIFIED_IN_REQUIRED} — docker, test_machine, fixtures or none (with a reason)`,
        })
        .optional(),
      /** An artifact or run-log reference of that check; required unless `verified_in` is `none`. */
      evidence: z.string().max(1000).optional(),
      /** Why nothing the run has could check it; required with `verified_in: none`. */
      reason: z.string().max(1000).optional(),
      /** What is left for the owner in one line; required with `steps`, else the owner steps say it. */
      left_for_owner: z
        .string()
        .max(1000)
        .refine((t) => t.trim().length > 0, {
          message:
            'left_for_owner must not be empty: what only the owner can check (real hardware, devices, credentials)',
        })
        .optional(),
    })
    .superRefine((b, ctx) => {
      const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
      if (!b.steps && !b.owner_steps && !b.run_steps && !b.run_cannot) {
        issue('owner_steps', 'owner_steps (what needs a person) or run_steps (what a test run does) are required');
      }
      if (b.steps && (b.owner_steps || b.run_steps || b.run_cannot)) {
        issue('steps', 'give owner_steps and run_steps, or steps, not both');
      }
      // With `run_cannot` the rest may come from the check the task carries: the master checks it there.
      if (b.owner_steps && !b.place && !b.run_cannot) {
        issue('place', 'place is required with owner_steps: the device, site or place, named as other checks name it');
      }
      if (!b.verified_in && !b.run_cannot) {
        issue('verified_in', `${VERIFIED_IN_REQUIRED} — docker, test_machine, fixtures or none (with a reason)`);
      }
      if (b.steps && b.left_for_owner === undefined) {
        issue(
          'left_for_owner',
          'left_for_owner is required: what only the owner can check (real hardware, devices, credentials)',
        );
      }
      if (b.verified_in === 'none' && !b.reason?.trim()) {
        issue('reason', 'verified_in none needs a reason: why Docker, a test machine and fixtures could not check it');
      }
      if (b.verified_in && b.verified_in !== 'none' && !b.evidence?.trim()) {
        issue(
          'evidence',
          `verified_in ${b.verified_in} needs evidence: an artifact or run-log reference of that check`,
        );
      }
    }),
);

export const TextBody = named(
  'TextBody',
  z.object({ text: BodyText.refine((t) => t.trim().length > 0, { message: 'Must not be empty' }) }),
);
export type TextBody = z.input<typeof TextBody>;

/**
 * `POST /tasks/:id/assumptions` (task VM-97): the decision; `risk` (task VM-3122) says what a wrong guess would cost.
 * With `inbox.assumption_cards: risky_only` (the default) only those become an inbox card. `risky` (task VM-1621) is
 * the same mark without a kind, as CLIs from before `risk` send it: still a card, so no costly guess is lost.
 */
export const AssumptionBody = named(
  'AssumptionBody',
  z.object({
    text: BodyText.refine((t) => t.trim().length > 0, { message: 'Must not be empty' }),
    risky: z.boolean().optional(),
    risk: z.enum(ASSUMPTION_RISKS).optional(),
  }),
);
export type AssumptionBody = z.input<typeof AssumptionBody>;

/**
 * A note on a task (task VM-879, SPEC §4.3 "Task notes"): append-only evidence or a remark by anyone who may read the
 * task (every run type of the project, controllers, the owner), signed with the actor, the run and the time. Notes are
 * never edited or deleted (they go with their task).
 */
export const TaskNote = named(
  'TaskNote',
  z.object({
    id: Ulid,
    task_id: Ulid,
    /** `owner`, `controller:<project>` / `controller:global`, `run:<id>`. */
    actor: z.string(),
    /** The run that wrote it; null for the owner and controllers. */
    run_id: Ulid.nullable(),
    /** The writing run's mode (`dev`, `test`, …), when a run wrote it. */
    run_mode: z.string().nullable(),
    text: z.string(),
    created_at: Timestamp,
  }),
);
export type TaskNote = z.infer<typeof TaskNote>;

/** `GET /tasks/:id/notes`: newest first. */
export const TaskNoteList = named('TaskNoteList', z.object({ items: z.array(TaskNote) }));
export type TaskNoteList = z.infer<typeof TaskNoteList>;

/** `GET /projects/:id/tasks` */
export const TASK_FILTERS = {
  key: 'string',
  title: 'string',
  type: TASK_TYPES,
  status: TASK_STATUSES,
  source: 'string',
  priority: 'number',
  size: TASK_SIZES,
  milestone_id: 'string',
  parent_id: 'string',
  labels: 'array',
  depends_on: 'array',
  mode: TASK_MODES,
  owner_review: 'boolean',
  attempts: 'number',
  created_by: 'string',
  created_at: 'time',
  updated_at: 'time',
  started_at: 'time',
  done_at: 'time',
} as const satisfies Record<string, FilterSpec>;

/** `GET /projects/:id/tasks`: list conventions + shorthands (`status`, `label`, `q`, …). Sorted by key number. */
export const TaskListQuery = listQuery(TASK_FILTERS, {
  status: TaskStatus.optional(),
  source: z.string().optional(),
  mode: TaskMode.optional(),
  milestone: z.string().optional(),
  label: z.string().optional(),
  q: z.string().optional(),
  /** Only the tasks of this open lane (key or ULID; VM-1046), subtasks included. */
  lane: z.string().max(64).optional(),
});
export type TaskListQuery = z.input<typeof TaskListQuery>;

/**
 * A task as lists show it (VM-3078): {@link Task} without its texts and run settings, which `GET /tasks/:id` has.
 * `merged` is only filled in while the task is open.
 */
export const TaskCard = named(
  'TaskCard',
  Task.omit({
    description: true,
    acceptance: true,
    handoff: true,
    assumptions: true,
    verification: true,
    test_verification: true,
    requirements: true,
    model_override: true,
    paths: true,
    pre_gate: true,
    lane: true,
    test_run_reason: true,
  }),
  'A task without its long texts, for boards and pickers',
);
export type TaskCard = z.infer<typeof TaskCard>;

/** `GET /projects/:id/task-board` */
export const TaskBoardQuery = z.object({
  /** The `as_of` of the caller's last answer: only what changed since then. */
  since: Timestamp.optional(),
  /** Which closed (done, cancelled) tasks a full answer holds: the newest ones (default) or all of them. */
  closed: z.enum(['recent', 'all']).optional(),
});
export type TaskBoardQuery = z.input<typeof TaskBoardQuery>;

export const TaskBoard = named(
  'TaskBoard',
  z.object({
    /** True: only the tasks changed since `since`; false: the whole answer, replacing what the caller had. */
    delta: z.boolean(),
    /** Key order. A full answer: every open task, the closed ones asked for and those open tasks depend on. */
    items: z.array(TaskCard),
    /** Ids of the tasks deleted since `since`; empty in a full answer. */
    deleted: z.array(Ulid),
    /** All tasks of the project, also those not in `items`. */
    counts: z.object({ open: z.int().min(0), done: z.int().min(0), cancelled: z.int().min(0) }),
    /** A full answer with every task of the project; null in a delta. */
    complete: z.boolean().nullable(),
    /**
     * A full answer without older closed tasks: every task closed at or after this time (`done_at`, else
     * `updated_at`) is in it. Null: nothing was left out, or a delta.
     */
    closed_since: Timestamp.nullable(),
    /** Send it back as `since`. */
    as_of: Timestamp,
  }),
  "The project's tasks as its board loads them",
);
export type TaskBoard = z.infer<typeof TaskBoard>;

/** `GET /projects/:id/task-search` */
export const TaskSearchQuery = z.object({ q: z.string().trim().min(1).max(500) });
export type TaskSearchQuery = z.input<typeof TaskSearchQuery>;
export const TaskSearchResult = named('TaskSearchResult', z.object({ ids: z.array(Ulid) }));
export type TaskSearchResult = z.infer<typeof TaskSearchResult>;

/** `GET /tasks/:id/linked` */
export const TaskLinked = named('TaskLinked', z.object({ items: z.array(TaskCard) }));
export type TaskLinked = z.infer<typeof TaskLinked>;

/** `GET /projects/:id/tasks/next?mode=` */
/** `mode` defaults to the run's mode for run tokens (another mode → 403), else `dev`. */
export const TaskNextQuery = z.object({
  mode: z.enum(SCHEDULED_MODES).optional(),
  /** Dev selection of this open lane (key or ULID; VM-810): what a run started with `lane` would get. */
  lane: NonEmptyString.max(64).optional(),
});
export type TaskNextQuery = z.input<typeof TaskNextQuery>;

/**
 * `POST /projects/:id/tasks/next` (VM-1895): a run's atomic take — the task `next` would give it, started (ready →
 * in_progress) in the same transaction, so two runs asking at once never get the same task.
 */
export const TaskTakeBody = z.object({
  /** Dev selection of this open lane (key or ULID): the run's own lane only. */
  lane: NonEmptyString.max(64).optional(),
});
export type TaskTakeBody = z.input<typeof TaskTakeBody>;

/** Task ref inside a bulk request: a ULID, a key, or a `ref` alias of an earlier/later create op. */
const BulkRef = NonEmptyString.max(64);
const BulkTaskCreate = TaskCreate.extend({
  parent_id: BulkRef.nullable().optional(),
  depends_on: z.array(BulkRef).optional(),
});
const BulkTaskPatch = TaskPatch.extend({
  parent_id: BulkRef.nullable().optional(),
  depends_on: z.array(BulkRef).optional(),
});

/** `POST /tasks/bulk` operations. Creates carry the target project (the path has none). */
export const TaskBulkOp = named(
  'TaskBulkOp',
  z.discriminatedUnion('op', [
    z.object({
      op: z.literal('create'),
      project_id: Ulid,
      /** Client alias (e.g. an external id like `VM-15`) later ops of the same request may use as a task ref. */
      ref: z.string().trim().min(1).max(64).optional(),
      task: BulkTaskCreate,
    }),
    // `expected_version` = If-Match per op (SPEC §17.1): a stale version fails the op with `version_conflict`.
    z.object({ op: z.literal('update'), id: BulkRef, patch: BulkTaskPatch, expected_version: Version.optional() }),
    z.object({ op: z.literal('delete'), id: BulkRef, expected_version: Version.optional() }),
    z.object({
      op: z.literal('action'),
      id: BulkRef,
      action: TaskAction,
      note: BodyText.optional(),
      expected_version: Version.optional(),
    }),
  ]),
);
export type TaskBulkOp = z.input<typeof TaskBulkOp>;

/** At most this many operations per bulk request. */
export const TASK_BULK_MAX = 1000;
export const TaskBulkRequest = named(
  'TaskBulkRequest',
  z.object({ ops: z.array(TaskBulkOp).min(1).max(TASK_BULK_MAX) }),
);
export type TaskBulkRequest = z.input<typeof TaskBulkRequest>;

export const TaskBulkResult = named(
  'TaskBulkResult',
  z.object({
    results: z.array(
      z.object({
        index: z.int().min(0),
        ok: z.boolean(),
        task: Task.optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      }),
    ),
  }),
);
export type TaskBulkResult = z.infer<typeof TaskBulkResult>;

/** `POST /projects/:id/requests` — cross-project request (SPEC §4.3). */
export const CrossProjectRequest = named(
  'CrossProjectRequest',
  z.object({
    /** Target project id or slug. */
    to_project: NonEmptyString,
    title: TitleText,
    description: BodyText.optional(),
    acceptance: z.array(BodyText).optional(),
    priority: TaskPriority.optional(),
    /** The calling task, set to `waiting` on the created request. */
    ref_task: TaskRef.optional(),
  }),
);
export type CrossProjectRequest = z.input<typeof CrossProjectRequest>;

export const CrossProjectRequestResult = named(
  'CrossProjectRequestResult',
  z.object({ request: Task, waiting: Task.nullable() }),
);
export type CrossProjectRequestResult = z.infer<typeof CrossProjectRequestResult>;

/**
 * An approved design a dev task depends on (VM-218): the design task, its proposal folder and screenshot artifacts.
 */
export const ApprovedDesign = named(
  'ApprovedDesign',
  z.object({
    key: z.string(),
    title: z.string(),
    /** Repo-relative proposal folder, `docs/design/proposals/<key>/`. */
    folder: z.string(),
    screenshots: z.array(z.object({ id: Ulid, name: z.string() })),
  }),
);
export type ApprovedDesign = z.infer<typeof ApprovedDesign>;

/** `GET /projects/:id/tasks/next` — the task (with acceptance + handoff) and answered inbox items linked to it. */
/**
 * A pending pre-merge gate a test run is offered (task VM-1706, SPEC §6.5): the hold task, the held run, why the gate
 * applies, the held branches with their merge branch and the commands to run on them merged together.
 */
export const PreGateOffer = z.object({
  hold: TaskKey,
  run_id: z.string(),
  reasons: z.array(z.string()),
  repos: z.array(z.object({ repo: z.string(), branch: z.string(), base: z.string() })),
  commands: z.array(z.string()),
});
export type PreGateOffer = z.infer<typeof PreGateOffer>;

export const TaskNext = named(
  'TaskNext',
  z.object({
    /** null when there is no actionable task in this mode. */
    task: Task.nullable(),
    answers: z.array(InboxItem),
    /**
     * Without a task: why nothing is actionable (VM-505) — e.g. "no actionable dev task in this lane: VM-1 waits for
     * VM-270 (waiting)", "no ready dev task in the main stream (open: 2 in_progress)".
     */
    reason: z.string().optional(),
    /** Dev work (VM-218): the approved designs the task depends on; the implementation matches them. */
    designs: z.array(ApprovedDesign).optional(),
    /** Notes on the task (VM-879), newest first, at most {@link NEXT_NOTES_MAX}; absent when it has none. */
    notes: z.array(TaskNote).optional(),
    /** How many notes the task has in all (more than `notes` shows: `vibem task show`). */
    notes_total: z.int().min(0).optional(),
    /** Test work (VM-1706): pending pre-merge gates, settled before the review tasks; absent when none. */
    pre_gates: z.array(PreGateOffer).optional(),
    /**
     * A dev run's first research or design task (VM-1839): the rules of that kind of work (paths, steps, output) the
     * run follows from now on; absent otherwise.
     */
    rules: z.string().optional(),
    /**
     * The atomic take (VM-1895, `vibem next --start`): true when this call started the task (ready → in_progress) for
     * the run; false when the task was already the run's (in progress, or a test run's review task).
     */
    started: z.boolean().optional(),
  }),
);
/** Notes `GET /projects/:id/tasks/next` carries (VM-879). */
export const NEXT_NOTES_MAX = 10;
export type TaskNext = z.infer<typeof TaskNext>;
