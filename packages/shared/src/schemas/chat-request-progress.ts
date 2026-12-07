// Progress cards (task VM-1001): a chat request kind. A controller or chat session that starts something long — a
// package sync, a node update, a manual run; pipeline runs execute as jobs (VM-988) — posts a card referencing the job
// or run. The chat shows it live (status, progress, elapsed, the last log lines) with Stop, Retry and Open. Nobody
// answers it: when the job or run ends the master answers it with the outcome and the session gets a finish message.
// A Retry by the owner reopens it (a job: the same job again; a run: a new run with the same mode, task and lane).
import { z } from 'zod';
import { BodyText, Timestamp, TitleText, Ulid } from './common.js';
import { named } from './registry.js';

export const PROGRESS_REF_TYPES = ['job', 'run'] as const;
export type ProgressRefType = (typeof PROGRESS_REF_TYPES)[number];

/** Run statuses a progress card treats as finished (an interactive session going `idle` is not). */
export const PROGRESS_RUN_ENDED = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited'] as const;
/** Job statuses a progress card treats as finished. */
export const PROGRESS_JOB_ENDED = ['succeeded', 'failed', 'cancelled'] as const;
/** Log lines a card shows. */
export const PROGRESS_LOG_LINES = 12;

export const ProgressRef = named(
  'ProgressRef',
  z.strictObject({ type: z.enum(PROGRESS_REF_TYPES), id: Ulid }),
  'What a progress card follows: a job or a run',
);
export type ProgressRef = z.infer<typeof ProgressRef>;

/** The spec of a `progress` request (VM-1001). */
export const ChatRequestProgressSpec = named(
  'ChatRequestProgressSpec',
  z.strictObject({
    ref: ProgressRef,
    /** One line; default from the job kind or run mode (`Job package_sync`, `Run dev`). */
    title: TitleText.optional(),
    /** What it is for (markdown). */
    what: BodyText.optional(),
    /** Set by the master: Retries from the card so far (a retried run's card follows the new run). */
    retries: z.int().min(0).max(1000).optional(),
  }),
);
export type ChatRequestProgressSpec = z.infer<typeof ChatRequestProgressSpec>;
export type ChatRequestProgressSpecInput = z.input<typeof ChatRequestProgressSpec>;

/** The outcome the session gets when the job or run ends (the request's answer). */
export const ChatRequestProgressAnswer = named(
  'ChatRequestProgressAnswer',
  z.strictObject({
    ref: ProgressRef,
    /** The job's or run's final status (`succeeded`, `failed`, `cancelled`, `stopped`, `lost`, …). */
    status: z.string(),
    /** It succeeded. */
    ok: z.boolean(),
    /** The job's error or the run's end reason. */
    error: z.string().nullable(),
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    duration_s: z.number().int().min(0).nullable(),
    /** Retries from the card so far (each reopens it). */
    retries: z.int().min(0),
  }),
);
export type ChatRequestProgressAnswer = z.infer<typeof ChatRequestProgressAnswer>;

/** `GET /chat-requests/:id/progress`: what the card shows right now. */
export const ChatProgressStatus = named(
  'ChatProgressStatus',
  z.object({
    ref: ProgressRef,
    /** The job kind or run mode. */
    label: z.string(),
    status: z.string(),
    ended: z.boolean(),
    ok: z.boolean(),
    /** Jobs: 0–100 and a message; runs: null. */
    percent: z.number().min(0).max(100).nullable(),
    message: z.string().nullable(),
    error: z.string().nullable(),
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    /** The last log lines, oldest first (job log; a run's system log). */
    log: z.array(z.string()),
    /** Stop applies now (owner: cancel the job, stop the run). */
    can_stop: z.boolean(),
    /** Retry applies now (it ended without success). */
    can_retry: z.boolean(),
    /** The web path that shows it in full. */
    open_path: z.string(),
    /** The project slug of a run (for the run page). */
    project: z.string().nullable(),
  }),
);
export type ChatProgressStatus = z.infer<typeof ChatProgressStatus>;

export const progressTitle = (spec: ChatRequestProgressSpec): string =>
  spec.title ?? `${spec.ref.type === 'job' ? 'Job' : 'Run'} ${spec.ref.id}`;

/** `succeeded in 2m 5s`, `failed after 40s: exit 1`, then `· retried 1×`. */
export function progressSummary(a: ChatRequestProgressAnswer): string {
  const took = a.duration_s === null ? '' : ` ${a.ok ? 'in' : 'after'} ${durationText(a.duration_s)}`;
  return `${a.status}${took}${a.error && !a.ok ? `: ${a.error}` : ''}${a.retries ? ` · retried ${a.retries}×` : ''}`;
}

/** `45s`, `2m 5s`, `1h 3m`. */
export function durationText(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
