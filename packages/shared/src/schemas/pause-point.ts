/**
 * Pause points (task VM-95, opt-in): a project pauses itself at a chosen point — after given tasks reach review or
 * done, or after a milestone's tasks are all done. One-shot unless recurring; with `focus` the scheduler gives out only
 * the trigger's tasks (plus `allow`) while the point is pending. No pause point = the project never pauses by itself.
 */
import { z } from 'zod';
import { NonEmptyString, TaskRef, Timestamp, Ulid } from './common.js';
import { MILESTONE_KEY_PATTERN } from './milestone.js';
import { named } from './registry.js';

export const PAUSE_POINT_ON = ['review', 'done'] as const;
/**
 * Pause after cycle (task VM-945): what happens to fix-ups of the cycle's tasks (a test run sent one back to ready)
 * while the project drains — `leave` (default) leaves them in ready for after the pause, `include` lets dev runs take
 * them as part of the cycle.
 */
export const CYCLE_FIXUPS = ['leave', 'include'] as const;
export const CycleFixups = z.enum(CYCLE_FIXUPS);
export type CycleFixups = z.infer<typeof CycleFixups>;

export const PausePointTrigger = named(
  'PausePointTrigger',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('tasks'),
      /** Fires when every one of these tasks reached `on` (verified and done also satisfy review). */
      task_ids: z.array(Ulid).min(1).max(50),
      on: z.enum(PAUSE_POINT_ON),
    }),
    z.object({
      kind: z.literal('milestone'),
      /** Fires when every non-cancelled task of the milestone is done. */
      milestone_id: Ulid,
    }),
    z.object({
      /**
       * Pause after cycle (task VM-945): while pending the project drains — no new task for dev or side-mode runs, active
       * runs finish, their work is merged and tested; fires when nothing of the cycle is in flight any more.
       */
      kind: z.literal('cycle'),
      /** The cycle's tasks: in progress or in review when the drain started (and those of the active runs). */
      task_ids: z.array(Ulid).max(5000),
      fixups: CycleFixups,
    }),
  ]),
);
export type PausePointTrigger = z.infer<typeof PausePointTrigger>;

export const PausePoint = named(
  'PausePoint',
  z.object({
    id: Ulid,
    project_id: Ulid,
    trigger: PausePointTrigger,
    /** Human description of the trigger, e.g. `after VM-12, VM-13 done` or `after milestone M5`. */
    label: NonEmptyString,
    /** While pending, `task next` offers only the trigger's tasks and `allow`. */
    focus: z.boolean(),
    allow: z.array(Ulid),
    /** Stays pending after firing (fires again the next time the condition becomes true). */
    recurring: z.boolean(),
    created_by: z.string(),
    created_at: Timestamp,
    /** Last time it fired; one-shot points are pending while null. */
    fired_at: Timestamp.nullable(),
    /** A pending `cycle` point (task VM-945): what the drain still waits for (active runs, merges, tests). */
    waiting: z.array(z.string()).optional(),
  }),
  'A pause point of a project (task VM-95)',
);
export type PausePoint = z.infer<typeof PausePoint>;

/**
 * Why a project is paused and which pause points are pending (task VM-175): in `GET /scheduler` per project and in
 * `GET /projects/:id/next-mode`; absent when the project has no pending point and was not paused by one.
 */
export const PauseState = named(
  'PauseState',
  z.object({
    /** Label of the pause point that paused the project while its "Paused: …" question is open, else null. */
    paused_by: z.string().nullable(),
    pending: z.array(z.object({ id: Ulid, label: z.string(), focus: z.boolean() })),
    /** The project drains (a pending pause after cycle, task VM-945): since when and what it still waits for. */
    draining: z.object({ id: Ulid, since: Timestamp, fixups: CycleFixups, waiting: z.array(z.string()) }).optional(),
  }),
);
export type PauseState = z.infer<typeof PauseState>;

/** `POST /projects/:id/pause-points`: exactly one of `after_tasks` / `after_milestone` / `after_cycle`. */
export const PausePointCreate = named(
  'PausePointCreate',
  z
    .object({
      after_tasks: z.array(TaskRef).min(1).max(50).optional(),
      /** For `after_tasks`: when they reach review or done (default done). */
      on: z.enum(PAUSE_POINT_ON).optional(),
      /** Milestone key (`M5`) or ULID. */
      after_milestone: z.union([z.string().regex(MILESTONE_KEY_PATTERN), Ulid]).optional(),
      /** Pause after cycle (task VM-945): drain the work in flight, then pause. */
      after_cycle: z.literal(true).optional(),
      /** For `after_cycle`: fix-ups of the cycle's tasks (default `leave`). */
      fixups: CycleFixups.optional(),
      focus: z.boolean().optional(),
      allow: z.array(TaskRef).max(50).optional(),
      recurring: z.boolean().optional(),
    })
    .refine((v) => [v.after_tasks, v.after_milestone, v.after_cycle].filter((x) => x !== undefined).length === 1, {
      message: 'give exactly one of after_tasks, after_milestone or after_cycle',
    })
    .refine((v) => v.fixups === undefined || v.after_cycle !== undefined, {
      message: '`fixups` belongs to after_cycle',
      path: ['fixups'],
    })
    .refine((v) => v.after_cycle === undefined || (!v.focus && !v.recurring && !v.allow?.length), {
      message: 'after_cycle takes no focus, allow or recurring',
      path: ['after_cycle'],
    })
    .refine((v) => v.on === undefined || v.after_tasks !== undefined, {
      message: '`on` belongs to after_tasks',
      path: ['on'],
    }),
);
export type PausePointCreate = z.input<typeof PausePointCreate>;
