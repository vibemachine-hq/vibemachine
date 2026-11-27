import type { ActivityEvent, EventEnvelope } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { EPHEMERAL_EVENT_TYPES, envelopeOf, matches, type EventBus, type EventFilter } from './bus.js';

const PAGE = 200;

/**
 * A durable outbox consumer (SPEC §17.3): notifications, webhooks, automations, audit sinks. It sees every committed
 * event matching `filter` at least once, in `seq` order, also those written while the master was down or before the
 * consumer finished the previous one. `handle` should be idempotent (an event may repeat after a crash).
 */
export interface OutboxConsumer {
  /** Stable name: the key of the persisted cursor. */
  name: string;
  filter?: EventFilter;
  /** Where a consumer without a stored cursor starts: `now` (default) skips history, `start` replays all. */
  from?: 'now' | 'start';
  /**
   * Payload versions the consumer understands, by event type (SPEC §17.22). Newer payloads are converted one version
   * down; events that cannot be converted are reported via `onError` and skipped. Unlisted types arrive as stored.
   */
  versions?: Readonly<Record<string, number>>;
  /** `row` is the stored event (actor and entity ids, which the envelope leaves out). */
  handle(event: EventEnvelope, row: ActivityEvent): void | Promise<void>;
}

export interface OutboxDispatcherOptions {
  repos: Pick<Repositories, 'events' | 'outboxCursors'>;
  bus: EventBus;
  /** Delay before a consumer whose handler threw is retried (default 5 s). */
  retryMs?: number;
  onError?: (consumer: string, event: EventEnvelope, err: unknown) => void;
}

interface ConsumerState {
  consumer: OutboxConsumer;
  running: Promise<void> | undefined;
  again: boolean;
  retry: NodeJS.Timeout | undefined;
}

/**
 * Feeds durable consumers from the `events` table (the outbox) with persisted cursors. The bus wakes it after each
 * commit; on start every consumer catches up from its cursor, so nothing is lost across restarts.
 */
export class OutboxDispatcher {
  private readonly consumers = new Map<string, ConsumerState>();
  private unsubscribe: (() => void) | undefined;
  private stopped = false;

  constructor(private readonly opts: OutboxDispatcherOptions) {}

  register(consumer: OutboxConsumer): void {
    if (this.consumers.has(consumer.name)) throw new Error(`outbox consumer ${consumer.name} already registered`);
    if (this.opts.repos.outboxCursors.get(consumer.name) === undefined) {
      this.opts.repos.outboxCursors.set(consumer.name, consumer.from === 'start' ? 0 : this.opts.bus.lastSeq());
    }
    this.consumers.set(consumer.name, { consumer, running: undefined, again: false, retry: undefined });
    if (this.unsubscribe) this.kick(consumer.name);
  }

  /** Subscribes to the bus and lets every consumer catch up from its cursor. */
  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = this.opts.bus.subscribe((event) => {
      if (!EPHEMERAL_EVENT_TYPES.has(event.type)) for (const name of this.consumers.keys()) this.kick(name);
    });
    for (const name of this.consumers.keys()) this.kick(name);
  }

  /** Stops waking consumers and waits for running handlers. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const state of this.consumers.values()) {
      if (state.retry) clearTimeout(state.retry);
      state.retry = undefined;
    }
    await Promise.all([...this.consumers.values()].map((s) => s.running));
  }

  /** Resolves when every consumer has handled all events committed so far (tests, shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      const running = [...this.consumers.values()].map((s) => s.running).filter(Boolean);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  /** Events each consumer is behind the newest durable event (the outbox lag metric). */
  lag(): Record<string, number> {
    const last = this.opts.bus.lastSeq();
    const out: Record<string, number> = {};
    for (const name of this.consumers.keys()) {
      out[name] = Math.max(0, last - (this.opts.repos.outboxCursors.get(name) ?? 0));
    }
    return out;
  }

  /** The envelope in the version the consumer asked for; undefined (reported) when it cannot be converted. */
  private versioned(consumer: OutboxConsumer, row: ActivityEvent): EventEnvelope | undefined {
    const want = consumer.versions?.[row.type];
    const have = row.schema_version ?? 1;
    if (want === undefined || want === have) return envelopeOf(row);
    const data = this.opts.bus.payloads.convert(row.type, row.data, have, want);
    if (data === undefined) {
      const event = envelopeOf(row);
      this.opts.onError?.(consumer.name, event, new Error(`${row.type} v${have} cannot be converted to v${want}`));
      return undefined;
    }
    return envelopeOf({ ...row, data: data as ActivityEvent['data'], schema_version: want });
  }

  private kick(name: string): void {
    const state = this.consumers.get(name);
    if (!state || this.stopped) return;
    if (state.running) {
      state.again = true;
      return;
    }
    state.running = this.drain(state).finally(() => {
      state.running = undefined;
      if (state.again) {
        state.again = false;
        this.kick(name);
      }
    });
  }

  private async drain(state: ConsumerState): Promise<void> {
    const { consumer } = state;
    const cursors = this.opts.repos.outboxCursors;
    let cursor = cursors.get(consumer.name) ?? 0;
    for (;;) {
      const rows = this.opts.repos.events.list({ after_seq: cursor, order: 'asc', limit: PAGE });
      for (const row of rows as ActivityEvent[]) {
        if (this.stopped) return;
        const event = this.versioned(consumer, row);
        if (!event) {
          cursor = row.seq;
          cursors.set(consumer.name, cursor);
          continue;
        }
        if (!consumer.filter || matches(event, consumer.filter)) {
          try {
            await consumer.handle(event, row);
          } catch (err) {
            // At-least-once: the cursor stays before the failed event; retry later.
            this.opts.onError?.(consumer.name, event, err);
            if (!this.stopped && !state.retry) {
              state.retry = setTimeout(() => {
                state.retry = undefined;
                this.kick(consumer.name);
              }, this.opts.retryMs ?? 5000);
              state.retry.unref?.();
            }
            return;
          }
        }
        cursor = row.seq;
        cursors.set(consumer.name, cursor);
      }
      if (rows.length < PAGE) return;
    }
  }
}
