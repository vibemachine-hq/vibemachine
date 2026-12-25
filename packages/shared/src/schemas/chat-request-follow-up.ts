// Follow-ups (task VM-1002): a chat request kind. A controller or chat session asks to be woken when something
// happens — a run pushed or ended, a task reached review/verified/done or was merged, an inbox item was answered, a
// job finished, a pipeline run succeeded — or at a time (once, or the next match of a cron expression), with an
// instruction for then. Nobody answers it: the master does when the condition holds, and the instruction reaches the
// session as a message (which wakes a sleeping one). The session posts the result in the chat and on the card
// (`vibem chat follow-up result`). The owner cancels it from the card.
import { z } from 'zod';
import { BodyText, QueryFlag, Timestamp, TitleText, Ulid } from './common.js';
import { named } from './registry.js';
import { PlanItemResult } from './chat-request-plan.js';

import { followUpWhenText } from './follow-up-when.js';

export * from './follow-up-when.js';

const TaskRef = z.string().trim().min(1).max(64);
const PipelineName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,64}$/);

/**
 * The condition of a follow-up. `time`: at `at`. `cron`: at the next match of `cron` (5 fields, in `tz`, default
 * UTC) after it was registered; the master sets `at`. `run_pushed`: the run pushed after the follow-up was registered;
 * `run_ended`: the run ended. `task_*`: the task reached that status or a later one (`review` < `verified` < `done`);
 * `task_merged`: a run of the task was merged into its merge branch after the follow-up was registered, or it is
 * verified or done. `inbox_answered`: the item has an answer. `job_finished`: the job ended. `deployed`: a pipeline run
 * (of `pipeline`, else any pipeline of the project) succeeded after the follow-up was registered (VM-991: pipelines
 * replace environments); the project is `project` (VM-1112), else the session's, and for the global controller without
 * one its global pipelines. A condition that can
 * no longer hold (the task was cancelled, the run or item is gone) fires too, with `met: false`.
 */
export const FollowUpWhen = named(
  'FollowUpWhen',
  z.discriminatedUnion('on', [
    z.strictObject({ on: z.literal('time'), at: Timestamp }),
    z.strictObject({
      on: z.literal('cron'),
      cron: z.string().trim().min(1).max(100),
      tz: z.string().trim().min(1).max(64).optional(),
      /** Set by the master: the match it fires at. */
      at: Timestamp.optional(),
    }),
    z.strictObject({ on: z.enum(['run_pushed', 'run_ended']), run: Ulid }),
    z.strictObject({
      on: z.enum(['task_review', 'task_merged', 'task_verified', 'task_done']),
      /** Task key or id; the master stores the key. */
      task: TaskRef,
      /** Set by the master. */
      task_id: Ulid.optional(),
    }),
    z.strictObject({ on: z.literal('inbox_answered'), item: Ulid }),
    z.strictObject({ on: z.literal('job_finished'), job: Ulid }),
    z.strictObject({
      on: z.literal('deployed'),
      pipeline: PipelineName.optional(),
      /** Set by the master: the id of `pipeline`, so a rename keeps it (VM-2376). */
      pipeline_id: Ulid.optional(),
      /** The project whose pipelines count (id or slug; VM-1112): the global controller names any, others their own. */
      project: z.string().trim().min(1).max(64).optional(),
      /** Set by the master: the project's id, or null for global pipelines (the global controller without `project`). */
      project_id: Ulid.nullable().optional(),
    }),
    z.strictObject({
      on: z.literal('ci_finished'),
      /**
       * The CI workflow's name as the host shows it (GitHub Actions: the workflow's `name:`) or its file name
       * (`nightly.yml`, VM-1710), matched case-insensitively.
       */
      workflow: z.string().trim().min(1).max(200),
      /** Only runs on this branch; absent = any branch. */
      branch: z.string().trim().min(1).max(255).optional(),
      /** Only this run (the host's run id, VM-1710): fires when it has completed, also before the follow-up was set. */
      ci_run: z
        .string()
        .regex(/^\d{1,20}$/)
        .optional(),
      /** The project whose repos run it (id or slug): the global controller names one, others their own. */
      project: z.string().trim().min(1).max(64).optional(),
      /** Set by the master: the project's id. */
      project_id: Ulid.optional(),
    }),
  ]),
  'When a follow-up fires: a time, a cron match or an event',
);
export type FollowUpWhen = z.infer<typeof FollowUpWhen>;

/** The spec of a `follow_up` request (VM-1002). */
export const ChatRequestFollowUpSpec = named(
  'ChatRequestFollowUpSpec',
  z.strictObject({
    when: FollowUpWhen,
    /** What the session does when it fires (markdown); it arrives as the message that wakes the session. */
    instruction: BodyText.refine((s) => s.trim().length > 0, 'an instruction is required'),
    /** One line; default from the condition (`Follow-up: VM-806 merged`). */
    title: TitleText.optional(),
  }),
);
export type ChatRequestFollowUpSpec = z.infer<typeof ChatRequestFollowUpSpec>;
export type ChatRequestFollowUpSpecInput = z.input<typeof ChatRequestFollowUpSpec>;

/** The title of a follow-up: its own, or the condition in words. */

/** The master's answer when it fires; `results` once the session reported what it did. */
export const ChatRequestFollowUpAnswer = named(
  'ChatRequestFollowUpAnswer',
  z.strictObject({
    fired_at: Timestamp,
    /** The condition held (false: it can no longer hold, e.g. the task was cancelled). */
    met: z.boolean(),
    /** What happened, one line (`VM-806 is merged (run 01M… into main)`). */
    note: z.string(),
    /** The session's result (item `result`): applied = done, failed, skipped. */
    results: z.array(PlanItemResult).max(1).optional(),
  }),
);
export type ChatRequestFollowUpAnswer = z.infer<typeof ChatRequestFollowUpAnswer>;

export const followUpTitle = (spec: Pick<ChatRequestFollowUpSpecInput, 'title' | 'when'>): string =>
  spec.title ?? `Follow-up: ${followUpWhenText(spec.when)}`;

/** `fired: VM-806 is merged · result applied: verified on main`. */
export function followUpSummary(a: ChatRequestFollowUpAnswer): string {
  const r = a.results?.[0];
  return `${a.met ? 'fired' : 'cannot happen'}: ${a.note}${r ? ` · result ${r.status}${r.note ? `: ${r.note}` : ''}` : ''}`;
}

/** `GET /runs/:id/follow-ups` (VM-1413): `all` = every controller session the caller may see, not only this chat's. */
export const FollowUpListQuery = z.object({ all: QueryFlag.optional() });
export type FollowUpListQuery = z.infer<typeof FollowUpListQuery>;

/** A pending follow-up as `vibem chat follow-up ls` shows it (VM-1413): the condition in words, no JSON to parse. */
export const FollowUpListItem = named(
  'FollowUpListItem',
  z.object({
    id: Ulid,
    /** The session that registered it (a refreshed controller's earlier one fires into the current session). */
    run_id: Ulid,
    project_id: Ulid,
    /** The project's slug. */
    project: z.string(),
    /** Its title, or the default `Follow-up: <condition>`. */
    title: z.string(),
    /** The condition as a sentence: `when VM-1385 is merged`, `at 2026-12-10 03:00 UTC`, `after the next deploy`. */
    condition: z.string(),
    when: FollowUpWhen,
    /** The first line of the instruction (at most 200 characters). */
    instruction_head: z.string(),
    instruction: z.string(),
    created_at: Timestamp,
    expires_at: Timestamp,
  }),
);
export type FollowUpListItem = z.infer<typeof FollowUpListItem>;

/** The first non-empty line of an instruction, at most `max` characters (`…` when cut or more lines follow). */
export function instructionHead(text: string, max = 200): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const first = lines.find(Boolean) ?? '';
  const more = lines.filter(Boolean).length > 1;
  if (first.length > max) return `${first.slice(0, max - 1)}…`;
  return more ? `${first} …` : first;
}
