import { z } from 'zod';
import { NonEmptyString, Timestamp, Ulid, BodyText, TitleText, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §4.4 */
export const MILESTONE_STATUSES = ['open', 'done'] as const;
export const MilestoneStatus = named('MilestoneStatus', z.enum(MILESTONE_STATUSES));
export type MilestoneStatus = z.infer<typeof MilestoneStatus>;

/** `M0`, `M1`, … */
export const MILESTONE_KEY_PATTERN = /^M\d+$/;

export const Milestone = named(
  'Milestone',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    key: z.string().regex(MILESTONE_KEY_PATTERN),
    title: NonEmptyString,
    /** Acceptance criteria checked by a test run (list, like task acceptance). */
    acceptance: z.array(z.string()),
    order: z.int(),
    /** Derived: `done` when every non-cancelled task of the milestone is done and its acceptance is checked. */
    status: MilestoneStatus,
    /** Last passed check of the acceptance by a test run (or the owner); null = not checked. */
    checked: z.object({ at: Timestamp, by: z.string(), note: z.string().nullable() }).nullable(),
    /** The last check when it failed (VM-2602); null = never checked, passed since, or the acceptance changed since. */
    failed_check: z.object({ at: Timestamp, by: z.string(), note: z.string().nullable() }).nullable(),
  }),
  'A project milestone (SPEC §4.4)',
);
export type Milestone = z.infer<typeof Milestone>;

/** API view of a milestone: the stored entity plus task counts. */
export const MilestoneView = named(
  'MilestoneView',
  Milestone.extend({
    progress: z.object({
      total: z.int().min(0),
      done: z.int().min(0),
      cancelled: z.int().min(0),
      open: z.int().min(0),
    }),
  }),
);
export type MilestoneView = z.infer<typeof MilestoneView>;

/** `POST /projects/:id/milestones/:mid/check` — a test run reports the milestone acceptance check. */
export const MilestoneCheck = named('MilestoneCheck', z.object({ passed: z.boolean(), note: BodyText.optional() }));
export type MilestoneCheck = z.input<typeof MilestoneCheck>;

export const MilestoneCreate = named(
  'MilestoneCreate',
  z.object({
    /** Derived (next `M<n>`) when omitted. */
    key: z.string().regex(MILESTONE_KEY_PATTERN).optional(),
    title: TitleText,
    acceptance: z.array(BodyText).optional(),
    order: z.int().optional(),
  }),
);
export type MilestoneCreate = z.input<typeof MilestoneCreate>;

export const MilestonePatch = named(
  'MilestonePatch',
  z
    .object({
      title: TitleText,
      acceptance: z.array(BodyText),
      order: z.int(),
    })
    .partial(),
);
export type MilestonePatch = z.input<typeof MilestonePatch>;
