import { z } from 'zod';
import { RUN_CI_TARGETS } from '../config/schema.js';
import { BodyText, TaskRef, TitleText } from './common.js';
import { Memory, MemoryPatch } from './memory.js';
import { named } from './registry.js';
import { TaskPriority } from './task.js';

/**
 * Small own actions of work runs (task VM-3161, SPEC §12.1): each has a narrow capability, a limit per run
 * (`run_rights.limits`), a required reason and a `run.right_used` event.
 */
export const RunRightReason = z
  .string()
  .trim()
  .min(10)
  .max(2000)
  .describe('Why the run does it (at least 10 characters)');

/** The narrow capabilities, each with its limit in `run_rights.limits`. */
export const RUN_RIGHT_LIMITS = {
  'memory.edit_own': 'memory_edits',
  'inbox.withdraw_own': 'inbox_withdrawals',
  'integrations.ci_own_branch': 'ci_starts',
  'integrations.ci_check': 'ci_starts',
  'tasks.unblock': 'unblocks',
  'tasks.raise_red_gate': 'raises',
  'inbox.owner_task': 'owner_tasks',
} as const;
export type RunRight = keyof typeof RUN_RIGHT_LIMITS;

export const OwnMemoryEdit = named(
  'OwnMemoryEdit',
  z.object({
    reason: RunRightReason,
    /** The change; `delete` instead removes the entry. */
    patch: MemoryPatch.optional(),
    delete: z.literal(true).optional(),
  }),
);
export type OwnMemoryEdit = z.input<typeof OwnMemoryEdit>;
export const OwnMemoryResult = named(
  'OwnMemoryResult',
  z.object({ memory: Memory.nullable().describe('The entry as changed; null when deleted') }),
);
export type OwnMemoryResult = z.infer<typeof OwnMemoryResult>;

export const InboxWithdraw = named('InboxWithdraw', z.object({ reason: RunRightReason }));
export type InboxWithdraw = z.input<typeof InboxWithdraw>;

export const RunOwnerTaskCreate = named(
  'RunOwnerTaskCreate',
  z.object({
    title: TitleText,
    /** What to do, step by step. */
    steps: BodyText,
    /** Why only a person can do it. */
    reason: RunRightReason,
    task_ids: z.array(TaskRef).max(20).optional(),
  }),
);
export type RunOwnerTaskCreate = z.input<typeof RunOwnerTaskCreate>;

export const RunCiStart = named(
  'RunCiStart',
  z.object({
    workflow: z.string().trim().min(1).max(200),
    /** The run's own branch or the repo's merge branch. */
    on: z.enum(RUN_CI_TARGETS),
    repo: z.string().trim().min(1).max(200).optional(),
    inputs: z.record(z.string().min(1).max(100), z.string().max(300)).optional(),
    reason: RunRightReason,
  }),
);
export type RunCiStart = z.input<typeof RunCiStart>;
export const RunCiStarted = named(
  'RunCiStarted',
  z.object({
    workflow: z.string(),
    repo: z.string(),
    ref: z.string(),
    /** False: one was queued or running for the branch's head commit already; that one is answered. */
    started: z.boolean(),
    /** The CI run; null when the host has not named it yet. */
    run: z.object({ id: z.string(), status: z.string(), url: z.string(), sha: z.string() }).nullable(),
    runs_url: z.string().nullable(),
  }),
);
export type RunCiStarted = z.infer<typeof RunCiStarted>;

export const TaskUnblock = named(
  'TaskUnblock',
  z.object({
    /** The run's own task that waits for it; optional when the run holds one open task. */
    for: TaskRef.optional(),
    reason: RunRightReason,
  }),
);
export type TaskUnblock = z.input<typeof TaskUnblock>;

export const TaskRaise = named(
  'TaskRaise',
  z.object({
    priority: TaskPriority.optional().describe('The new priority, higher than now; default and highest for runs: 1'),
    /** The failing check's name on the integration branch. */
    check: z.string().trim().min(1).max(300),
    repo: z.string().trim().min(1).max(200).optional(),
    reason: RunRightReason,
  }),
);
export type TaskRaise = z.input<typeof TaskRaise>;
