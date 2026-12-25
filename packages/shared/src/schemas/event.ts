import { z } from 'zod';
import { JsonObject, Timestamp, Ulid } from './common.js';
import { listQuery } from '../api/list.js';
import { named } from './registry.js';

/** WebSocket event types (API.md, "WebSocket events"). */
export const EVENT_TYPES = [
  'task.created',
  'task.updated',
  'task.deleted',
  'run.queued',
  'run.started',
  'run.event',
  'run.log',
  'run.ended',
  'inbox.created',
  'inbox.answered',
  'inbox.resolved',
  'node.heartbeat',
  'node.status',
  'node.device',
  'account.state',
  'memory.created',
  'config.changed',
  'prompt.changed',
  'job.created',
  'job.updated',
  'job.finished',
  'activity',
] as const;
export const EventType = named('EventType', z.enum(EVENT_TYPES));
export type EventType = z.infer<typeof EventType>;

/** Envelope of every message on `/api/v1/events`; clients resume with `since_seq`. */
export const EventEnvelope = named(
  'EventEnvelope',
  z.object({
    seq: z.int().min(0),
    ts: Timestamp,
    type: EventType,
    project_id: Ulid.optional(),
    data: z.unknown(),
    /** Version of the payload schema of `type` (SPEC §17.22); live-only events carry 1. */
    schema_version: z.int().min(1).optional(),
    /** Request/trace that caused the event (SPEC §17.9), when it came from one. */
    request_id: z.string().optional(),
    trace_id: z.string().optional(),
  }),
);
export type EventEnvelope = z.infer<typeof EventEnvelope>;

/** SPEC §4.11 `events`: activity / audit log entry (`GET /activity`). */
export const ActivityEvent = named(
  'ActivityEvent',
  z.object({
    id: Ulid,
    seq: z.int().min(0),
    ts: Timestamp,
    /** Free-form dotted type, e.g. `task.done`, `milestone.done`, `run.failed`, `prompt.edited`. */
    type: z.string(),
    project_id: Ulid.nullable(),
    /** Who caused it: `owner`, `controller:<project>`, `run:<id>`, `node:<id>`, `system`. */
    actor: z.string(),
    summary: z.string(),
    data: JsonObject,
    /** Payload schema version of `type` (SPEC §17.22). */
    schema_version: z.int().min(1).optional(),
    /** Correlation (SPEC §17.9); null when the event did not come from a request / concern such an entity. */
    request_id: z.string().nullable().optional(),
    trace_id: z.string().nullable().optional(),
    task_id: Ulid.nullable().optional(),
    run_id: Ulid.nullable().optional(),
    node_id: Ulid.nullable().optional(),
  }),
  'Activity / audit log entry',
);
export type ActivityEvent = z.infer<typeof ActivityEvent>;

/** The entities of an event with a page of their own that may be deleted since (VM-2546). */
export const ACTIVITY_ENTITIES = ['task', 'run', 'milestone'] as const;
export type ActivityEntity = (typeof ACTIVITY_ENTITIES)[number];

/** An entry as `GET /activity` answers it: the stored event with what is gone now. */
export const ActivityEntry = named(
  'ActivityEntry',
  ActivityEvent.extend({
    /** Entities the entry is about that no longer exist: a link to them would open "not found". Absent = none. */
    gone: z.array(z.enum(ACTIVITY_ENTITIES)).optional(),
  }),
  'Activity / audit log entry as listed',
);
export type ActivityEntry = z.infer<typeof ActivityEntry>;

/** The ids of an event's {@link ACTIVITY_ENTITIES}: its own columns, else its data. */
export function activityEntityIds(
  ev: Pick<ActivityEvent, 'type' | 'data' | 'task_id' | 'run_id'>,
): Partial<Record<ActivityEntity, string>> {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const prefix = ev.type.split('.')[0];
  const nested = ev.data['milestone'];
  const task = ev.task_id ?? (/^(tasks?|milestone)$/.test(prefix ?? '') ? str(ev.data['task_id']) : undefined);
  const milestone =
    prefix === 'milestone'
      ? (str(ev.data['id']) ?? (nested && typeof nested === 'object' ? str((nested as JsonObject)['id']) : undefined))
      : undefined;
  return { ...(task ? { task } : {}), ...(ev.run_id ? { run: ev.run_id } : {}), ...(milestone ? { milestone } : {}) };
}

/**
 * Activity type filter token: a dotted type or prefix (`task`, `task.done`, `secret.put`, `git_provider.renamed`).
 * Segments take `_` like the recorded types do (task VM-107); the filter compares with `substr`, not `LIKE`.
 */
export const ACTIVITY_TYPE_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/;
/** Default and maximum page size of `GET /activity`. */
export const ACTIVITY_PAGE = { default: 100, max: 500 } as const;

/**
 * `GET /activity` (newest first). `type` is a comma list of types or prefixes (`task` = `task.*`), `since` keeps
 * entries with `ts >= since`, `before_seq` pages backwards (pass the last `seq` of the previous page).
 */
/**
 * `GET /activity`, newest first. Paged by `cursor` (or the older `before_seq`); filtered by the shorthands below
 * (the log is paged in the database, so it takes no `filter[…]`).
 */
/** A comma list of event types or type prefixes (`task` = `task` + `task.*`). */
const ActivityTypes = z
  .string()
  .max(500)
  .transform((s) =>
    s
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().regex(ACTIVITY_TYPE_PATTERN, 'invalid activity type')).max(20));

export const ActivityListQuery = listQuery(
  {},
  {
    project: z.string().max(64).optional(),
    type: ActivityTypes.optional(),
    /** Leaves these types or prefixes out (VM-2505: simple mode's Dashboard feed has no system events). */
    without: ActivityTypes.optional(),
    /** Leaves the events of these job kinds out, except those of a failed job (VM-2817: the Dashboard and backups). */
    without_jobs: ActivityTypes.optional(),
    since: z.iso.datetime().optional(),
    /** `ts < until` (task 385: time-range filter of the Activity page). */
    until: z.iso.datetime().optional(),
    /** Exact actor, or an actor kind: `controller` matches `controller` and `controller:*` (task 385). */
    actor: z.string().trim().min(1).max(200).optional(),
    /** Events of one run (task 406: the owner's messages of a controller/chat session, `type=run.input`). */
    run: z.string().trim().min(1).max(64).optional(),
    /** Events of one node, by id (VM-2841: the commands that ran on its machine). */
    node: z.string().trim().min(1).max(64).optional(),
    before_seq: z.coerce.number().int().min(1).optional(),
  },
);
export type ActivityListQuery = z.input<typeof ActivityListQuery>;
