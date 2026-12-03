import { z } from 'zod';
import { BodyText, NonEmptyString, Timestamp, TitleText, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §17.35 */
export const LANE_STATUSES = ['open', 'closed'] as const;
export const LaneStatus = named('LaneStatus', z.enum(LANE_STATUSES));
export type LaneStatus = z.infer<typeof LaneStatus>;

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
    /** Explicit task set (task ULIDs). */
    task_ids: z.array(Ulid),
    /** Dynamic task set (in addition to `task_ids`); the milestone stored as its ULID. */
    filter: z.object({ milestone_id: Ulid.optional(), labels: z.array(z.string()).optional() }).nullable(),
    /** Globs (relative to each repo root) the lane's runs own; disjoint from the other open lanes. */
    owned_paths: z.array(z.string()),
    /** Optional preferences for the lane's runs. */
    model: z.string().nullable(),
    node: z.string().nullable(),
    /** Why the lane is independent (also recorded as a `decision` memory entry). */
    justification: z.string(),
    decision_id: Ulid.nullable(),
    /** Set while a merge conflict involving the lane is unresolved (its merge task). */
    paused: z.object({ reason: z.string(), task_id: Ulid.nullable(), at: Timestamp }).nullable(),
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
    /** Required: why this work is independent of the other lanes (no cross-lane deps, disjoint paths). */
    justification: BodyText.refine((s) => s.trim().length >= 10, { message: 'justify the independence in a sentence' }),
  }),
);
export type LaneCreate = z.input<typeof LaneCreate>;

export const LanePatch = named(
  'LanePatch',
  z
    .object({
      name: TitleText,
      tasks: z.array(NonEmptyString).max(500),
      filter: LaneFilter.nullable(),
      owned_paths: z.array(LaneGlob).min(1).max(50),
      model: NonEmptyString.nullable(),
      node: NonEmptyString.nullable(),
    })
    .partial(),
);
export type LanePatch = z.input<typeof LanePatch>;

export const LaneClose = named('LaneClose', z.object({ reason: BodyText.optional() }));
export type LaneClose = z.input<typeof LaneClose>;
