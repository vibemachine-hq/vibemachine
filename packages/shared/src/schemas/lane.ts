import { z } from 'zod';
import { BodyText, NonEmptyString, Timestamp, TitleText, Ulid, Version } from './common.js';
import { named } from './registry.js';
import { RunProfile } from './run-profile.js';

/** SPEC §17.35 */
export const LANE_STATUSES = ['open', 'closed'] as const;
export const LaneStatus = named('LaneStatus', z.enum(LANE_STATUSES));
export type LaneStatus = z.infer<typeof LaneStatus>;

/**
 * What an ordered lane (VM-863) does when its first unfinished task cannot be taken (blocked, waiting, not ready, or
 * held by its dependencies): `stop` = the lane waits for it; `skip` = take the next one and come back to it.
 */
export const LANE_ORDER_POLICIES = ['stop', 'skip'] as const;
export const LaneOrderPolicy = named('LaneOrderPolicy', z.enum(LANE_ORDER_POLICIES));
export type LaneOrderPolicy = z.infer<typeof LaneOrderPolicy>;

/** `A`, `B`, … (`AA` after `Z`). */
export const LANE_KEY_PATTERN = /^[A-Z]{1,2}$/;

/** A glob relative to a repo root (`packages/web/**`, `docs/*.md`); no absolute paths, no `..`. */
export const LaneGlob = z
  .string()
  .min(1)
  .max(200)
  .refine((g) => !g.startsWith('/') && !g.split('/').includes('..') && !g.includes('\\'), {
    message: 'a relative glob without .. or backslashes',
  });

/** Dynamic task set: open tasks of the milestone (key or ULID) carrying every label. */
export const LaneFilter = named(
  'LaneFilter',
  z
    .object({
      milestone: NonEmptyString.optional(),
      labels: z.array(NonEmptyString).max(20).optional(),
    })
    .refine((f) => f.milestone !== undefined || (f.labels?.length ?? 0) > 0, {
      message: 'a filter needs a milestone or labels',
    }),
);
export type LaneFilter = z.infer<typeof LaneFilter>;

export const Lane = named(
  'Lane',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    key: z.string().regex(LANE_KEY_PATTERN),
    name: NonEmptyString,
    status: LaneStatus,
    /** Explicit task set (task ULIDs); in an ordered lane also the order its runs take them in. */
    task_ids: z.array(Ulid),
    /**
     * Strict order (VM-863): the lane's dev runs take the first task of `task_ids` that is not finished (a container's
     * subtasks take its place; filter matches follow the list), instead of the highest priority.
     */
    ordered: z.boolean(),
    /** Ordered lanes: what happens when the first unfinished task cannot be taken. */
    order_policy: LaneOrderPolicy,
    /**
     * Ordered lanes: a task in review holds the next one until its run's branch is merged (default off: review and
     * test of a task do not hold the next dev task).
     */
    wait_for_merge: z.boolean(),
    /** Dynamic task set (in addition to `task_ids`); the milestone stored as its ULID. */
    filter: z.object({ milestone_id: Ulid.optional(), labels: z.array(z.string()).optional() }).nullable(),
    /** Globs (relative to each repo root) the lane's runs own; disjoint from the other open lanes. */
    owned_paths: z.array(z.string()),
    /** Optional preferences for the lane's runs. */
    model: z.string().nullable(),
    node: z.string().nullable(),
    /**
     * Which account, model and effort run the lane's tasks (VM-1910); a task's own profile replaces it entirely
     * (`effectiveRunProfile`). Null = none. Honoured from VM-1911.
     */
    run_profile: RunProfile.nullable(),
    /** Why the lane is independent; in the lane's `lane.opened` / `lane.updated` events, never a memory entry (VM-1595). */
    justification: z.string(),
    /** The `decision` memory entry older lanes recorded at opening; null since VM-1595. */
    decision_id: Ulid.nullable(),
    /**
     * Set while a merge conflict involving the lane is unresolved (its merge task). `task_ids` (VM-2042): every merge
     * task the lane waits for when more than one conflict involves it (`task_id` is the first); absent = only `task_id`.
     */
    paused: z
      .object({ reason: z.string(), task_id: Ulid.nullable(), task_ids: z.array(Ulid).optional(), at: Timestamp })
      .nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    closed_at: Timestamp.nullable(),
    closed_reason: z.string().nullable(),
  }),
  'A parallel lane within a project (SPEC §17.35)',
);
export type Lane = z.infer<typeof Lane>;

/** API view: the lane plus its current task set. */
export const LaneView = named(
  'LaneView',
  Lane.extend({
    tasks: z.array(z.object({ id: Ulid, key: z.string(), title: z.string(), status: z.string(), priority: z.int() })),
    progress: z.object({ total: z.int().min(0), done: z.int().min(0), open: z.int().min(0) }),
    /**
     * An open, unpaused lane whose run would find no task now: why (VM-505; `tasks/next` for the lane), e.g. "no
     * actionable dev task in this lane: VM-1 waits for VM-270 (waiting)". Absent when the lane has ready work.
     */
    idle_reason: z.string().optional(),
    /**
     * A paused lane whose merge task nobody works on (VM-632: no active run holds it and it is in review, blocked,
     * waiting or backlog): why, e.g. "its run was lost (VM-628 in review)". Absent while a run (or the next merge run,
     * the task being ready) can still unpause it.
     */
    stuck: z.string().optional(),
    /**
     * Create/update answers only (VM-810): finished tasks named in `tasks`/`add_tasks` that were skipped instead of
     * failing the call (done or cancelled work cannot join a lane; ones it already holds stay).
     */
    skipped: z.array(z.object({ task: z.string(), status: z.string() })).optional(),
  }),
);
export type LaneView = z.infer<typeof LaneView>;

export const LaneCreate = named(
  'LaneCreate',
  z.object({
    name: TitleText,
    /** Task keys or ULIDs of the project. */
    tasks: z.array(NonEmptyString).max(500).optional(),
    filter: LaneFilter.optional(),
    owned_paths: z.array(LaneGlob).min(1).max(50),
    model: NonEmptyString.optional(),
    node: NonEmptyString.optional(),
    /** Account, model and effort for the lane's tasks (VM-1910); null or an empty profile = none. */
    run_profile: RunProfile.nullable().optional(),
    /** Strict order: `tasks` in the order the lane's runs take them (VM-863). */
    ordered: z.boolean().optional(),
    order_policy: LaneOrderPolicy.optional(),
    wait_for_merge: z.boolean().optional(),
    /** Required: why this work is independent of the other lanes (no cross-lane deps, disjoint paths). */
    justification: BodyText.refine((s) => s.trim().length >= 10, { message: 'justify the independence in a sentence' }),
  }),
);
export type LaneCreate = z.input<typeof LaneCreate>;

/** Where tasks go in a lane's list (VM-863): before or after a task of the list; neither = the end. */
const LanePosition = z.object({ before: NonEmptyString.optional(), after: NonEmptyString.optional() });
const onePosition = (p: { before?: string | undefined; after?: string | undefined }) =>
  p.before === undefined || p.after === undefined;

export const LanePatch = named(
  'LanePatch',
  z
    .object({
      name: TitleText,
      /** Replaces the explicit task list (in this order). */
      tasks: z.array(NonEmptyString).max(500),
      filter: LaneFilter.nullable(),
      owned_paths: z.array(LaneGlob).min(1).max(50),
      model: NonEmptyString.nullable(),
      node: NonEmptyString.nullable(),
      /** Replaces the lane's run profile (VM-1910); null (or an empty profile) clears it. */
      run_profile: RunProfile.nullable(),
      ordered: z.boolean(),
      order_policy: LaneOrderPolicy,
      wait_for_merge: z.boolean(),
      /** A new justification (VM-1595: kept on the lane and in its `lane.updated` event). */
      justification: BodyText.refine((s) => s.trim().length >= 10, {
        message: 'justify the independence in a sentence',
      }),
      /** Inserts tasks (keys or ULIDs) before/after a task of the list, else at the end (VM-863). */
      add_tasks: LanePosition.extend({ tasks: z.array(NonEmptyString).min(1).max(500) }).refine(onePosition, {
        message: 'before or after, not both',
      }),
      /** Removes tasks from the explicit list. */
      remove_tasks: z.array(NonEmptyString).min(1).max(500),
      /** Moves one task of the list before or after another one (VM-863). */
      move: LanePosition.extend({ task: NonEmptyString }).refine(
        (m) => onePosition(m) && (m.before !== undefined || m.after !== undefined),
        { message: 'move needs before or after (one of them)' },
      ),
    })
    .partial(),
);
export type LanePatch = z.input<typeof LanePatch>;

export const LaneClose = named('LaneClose', z.object({ reason: BodyText.optional() }));
export type LaneClose = z.input<typeof LaneClose>;
