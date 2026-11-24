import { EVENT_TYPES, type ActivityEvent, type EventEnvelope, type EventType, type JsonObject } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { Redactor } from '../redact.js';

/** Live-only event types: high volume, not written to the audit log and not replayed on resume. */
export const EPHEMERAL_EVENT_TYPES: ReadonlySet<string> = new Set(['run.event', 'node.heartbeat']);

const REPLAY_PAGE = 500;
/** Most events one resume replays; a client further behind reloads state instead. */
export const REPLAY_LIMIT = 10_000;

const WS_TYPES: ReadonlySet<string> = new Set(EVENT_TYPES);

export interface PublishInput {
  /** A WS event type (`task.updated`, …) or a free-form activity type (`milestone.done`), sent as `activity`. */
  type: string;
  project_id?: string | null;
  /** `owner`, `controller:<project>`, `run:<id>`, `node:<id>`, `system`. */
  actor: string;
  summary?: string;
  data?: JsonObject;
}

export type EventListener = (event: EventEnvelope) => void;

/** Which events a subscriber wants. */
export interface EventFilter {
  /** Event types or type prefixes (`task` = `task.*`); empty/undefined = all. */
  topics?: readonly string[];
  /** Only events of these projects (events without a project are dropped). Undefined = all projects. */
  projects?: readonly string[];
}

/** Envelope of a stored activity row: known WS types keep their payload, other rows travel as `activity`. */
export function envelopeOf(row: ActivityEvent): EventEnvelope {
  const typed = WS_TYPES.has(row.type) && row.type !== 'activity';
  return {
    seq: row.seq,
    ts: row.ts,
    type: (typed ? row.type : 'activity') as EventType,
    ...(row.project_id ? { project_id: row.project_id } : {}),
    data: typed ? row.data : row,
  };
}

export function matches(event: EventEnvelope, filter: EventFilter): boolean {
  if (filter.projects && !(event.project_id && filter.projects.includes(event.project_id))) return false;
  const topics = filter.topics;
  if (!topics || topics.length === 0) return true;
  return topics.some((t) => event.type === t || event.type.startsWith(`${t}.`));
}

export interface EventBusOptions {
  repos: Pick<Repositories, 'events'>;
  now?: () => number;
  /** Summaries and data are redacted before they are stored or sent (vault values + token patterns, task 18). */
  redactor?: Redactor;
}

/**
 * In-process event bus (SPEC §4.11, API.md "WebSocket events"). Durable events are appended to the `events` table
 * first, so their `seq` is the resume cursor; ephemeral ones (`run.event`, `node.heartbeat`) carry the last durable
 * `seq` and are never replayed. Publishing is synchronous, like the database.
 */
export class EventBus {
  private readonly repos: EventBusOptions['repos'];
  private readonly now: () => number;
  private readonly listeners = new Set<EventListener>();
  private seq: number | undefined;

  private readonly redactor: Redactor;

  constructor(opts: EventBusOptions) {
    this.repos = opts.repos;
    this.now = opts.now ?? Date.now;
    this.redactor = opts.redactor ?? new Redactor();
  }

  /** Seq of the newest durable event (0 when there is none). */
  lastSeq(): number {
    return (this.seq ??= this.repos.events.list({ limit: 1 })[0]?.seq ?? 0);
  }

  publish(raw: PublishInput): EventEnvelope {
    const input: PublishInput = {
      ...raw,
      ...(raw.summary !== undefined ? { summary: this.redactor.redactString(raw.summary) } : {}),
      ...(raw.data !== undefined ? { data: this.redactor.redact(raw.data) } : {}),
    };
    let event: EventEnvelope;
    if (EPHEMERAL_EVENT_TYPES.has(input.type)) {
      event = {
        seq: this.lastSeq(),
        ts: new Date(this.now()).toISOString(),
        type: input.type as EventType,
        ...(input.project_id ? { project_id: input.project_id } : {}),
        data: input.data ?? {},
      };
    } else {
      const row = this.repos.events.append(input);
      this.seq = row.seq;
      event = envelopeOf(row);
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing subscriber must not break the publisher or other subscribers.
      }
    }
    return event;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  /** Durable events with `seq > afterSeq`, oldest first, at most `limit` (the caller detects truncation). */
  replay(afterSeq: number, filter: EventFilter = {}, limit = REPLAY_LIMIT): EventEnvelope[] {
    const out: EventEnvelope[] = [];
    const project = filter.projects?.length === 1 ? { project_id: filter.projects[0] as string } : {};
    let cursor = afterSeq;
    for (;;) {
      const rows = this.repos.events.list({ after_seq: cursor, order: 'asc', limit: REPLAY_PAGE, ...project });
      for (const row of rows) {
        const event = envelopeOf(row);
        if (matches(event, filter)) out.push(event);
        if (out.length >= limit) return out;
      }
      if (rows.length < REPLAY_PAGE) return out;
      cursor = (rows[rows.length - 1] as ActivityEvent).seq;
    }
  }
}
