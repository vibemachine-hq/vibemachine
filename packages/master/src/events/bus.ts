import {
  EVENT_PAYLOADS,
  EVENT_TYPES,
  type ActivityEvent,
  type EventEnvelope,
  type EventPayloadRegistry,
  type EventType,
  type JsonObject,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { currentCorrelation } from '../observability/context.js';
import { Redactor } from '../redact.js';

/** Live-only event types: high volume, not written to the audit log and not replayed on resume. */
export const EPHEMERAL_EVENT_TYPES: ReadonlySet<string> = new Set(['run.event', 'run.log', 'node.heartbeat']);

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
  /** Entity ids; default from the correlation context (and `run:<id>` actors). */
  task_id?: string;
  run_id?: string;
  node_id?: string;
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
    schema_version: row.schema_version ?? 1,
    ...(row.request_id ? { request_id: row.request_id } : {}),
    ...(row.trace_id ? { trace_id: row.trace_id } : {}),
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
  /**
   * Runs a function in one SQLite transaction (`MasterDatabase.transaction`; nested calls become savepoints). Without
   * it `atomic()` only defers delivery (unit tests with a bare repository).
   */
  transaction?: <T>(fn: () => T) => T;
  /** Payload schemas/versions (SPEC §17.22); default `EVENT_PAYLOADS`. */
  payloads?: EventPayloadRegistry;
  now?: () => number;
  /** Summaries and data are redacted before they are stored or sent (vault values + token patterns, task 18). */
  redactor?: Redactor;
}

/**
 * In-process event bus (SPEC §4.11, API.md "WebSocket events"). Durable events are appended to the `events` table
 * (the outbox, SPEC §17.3), so their `seq` is the resume cursor; ephemeral ones (`run.event`, `node.heartbeat`) carry
 * the last durable `seq` and are never replayed. Publishing is synchronous, like the database.
 *
 * State changes and their events commit together: services wrap a change in `atomic()`, which runs it in one SQLite
 * transaction and hands events to live listeners only after the outermost commit (a rollback, also of a nested
 * savepoint, discards its events). Consumers that must not miss anything across restarts read the outbox with a
 * persisted cursor (`OutboxDispatcher`).
 */
export class EventBus {
  private readonly repos: EventBusOptions['repos'];
  private readonly now: () => number;
  private readonly listeners = new Set<EventListener>();
  private seq: number | undefined;

  private readonly redactor: Redactor;
  private readonly transaction: (<T>(fn: () => T) => T) | undefined;
  readonly payloads: EventPayloadRegistry;
  /** Nesting depth of `atomic()` calls; events published inside wait in `pending` until depth 0 commits. */
  private depth = 0;
  private pending: EventEnvelope[] = [];

  constructor(opts: EventBusOptions) {
    this.repos = opts.repos;
    this.transaction = opts.transaction;
    this.payloads = opts.payloads ?? EVENT_PAYLOADS;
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
        schema_version: 1,
      };
    } else {
      const ctx = currentCorrelation();
      const actorRun = /^run:([0-9A-Z]{26})$/.exec(input.actor)?.[1];
      const row = this.repos.events.append({
        ...input,
        schema_version: this.payloads.versionOf(input.type),
        request_id: ctx?.request_id ?? null,
        trace_id: ctx?.trace_id ?? null,
        task_id: input.task_id ?? ctx?.task_id ?? null,
        run_id: input.run_id ?? actorRun ?? ctx?.run_id ?? null,
        node_id: input.node_id ?? ctx?.node_id ?? null,
      });
      this.seq = row.seq;
      event = envelopeOf(row);
    }
    if (this.depth > 0) this.pending.push(event);
    else this.deliver(event);
    return event;
  }

  /**
   * Runs `fn` atomically with the events it publishes (SPEC §17.3): one transaction (a savepoint when nested);
   * listeners see the events only after the outermost commit; on a throw the events of that level are dropped.
   * `fn` must be synchronous (better-sqlite3).
   */
  atomic<T>(fn: () => T): T {
    const mark = this.pending.length;
    this.depth++;
    let committed = false;
    try {
      const result = this.transaction ? this.transaction(fn) : fn();
      committed = true;
      return result;
    } catch (err) {
      this.pending.length = mark;
      this.seq = undefined;
      throw err;
    } finally {
      this.depth--;
      if (this.depth === 0 && committed) {
        const events = this.pending;
        this.pending = [];
        for (const event of events) this.deliver(event);
      }
    }
  }

  private deliver(event: EventEnvelope): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing subscriber must not break the publisher or other subscribers.
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  /**
   * Whether durable events right after `afterSeq` are gone (VM-1505: activity log retention deleted the head), so a
   * resume from it would silently miss them.
   */
  pruned(afterSeq: number): boolean {
    const oldest = this.repos.events.list({ order: 'asc', limit: 1 })[0]?.seq;
    return oldest !== undefined && oldest > afterSeq + 1 && afterSeq > 0;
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
