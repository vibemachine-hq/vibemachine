import { z } from 'zod';
import { NonEmptyString, Ulid, BodyText, TitleText, Version } from './common.js';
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
    status: MilestoneStatus,
  }),
  'A project milestone (SPEC §4.4)',
);
export type Milestone = z.infer<typeof Milestone>;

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
      status: MilestoneStatus,
    })
    .partial(),
);
export type MilestonePatch = z.input<typeof MilestonePatch>;
