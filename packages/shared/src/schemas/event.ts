import { z } from 'zod';
import { JsonObject, Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/** WebSocket event types (API.md, "WebSocket events"). */
export const EVENT_TYPES = [
  'task.created',
  'task.updated',
  'task.deleted',
  'run.queued',
  'run.started',
  'run.event',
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
  }),
  'Activity / audit log entry',
);
export type ActivityEvent = z.infer<typeof ActivityEvent>;

/** `GET /activity` */
export const ActivityListQuery = z.object({
  project: z.string().optional(),
  type: z.string().optional(),
  since: z.iso.datetime().optional(),
});
export type ActivityListQuery = z.input<typeof ActivityListQuery>;
