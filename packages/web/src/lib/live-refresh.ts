/**
 * Refetches the queries live events touch without flooding the master (VM-2234). A burst of events is one refetch per
 * query: the first event after a quiet spell refetches at once (after {@link FLUSH_MS}), later ones wait until the query
 * has rested for a share of what its last load took ({@link gapMs}), and a query is never loaded twice at the same time:
 * an event during a load means one more load after it. In a hidden tab the rest is {@link HIDDEN_GAP_MS}; showing the
 * tab refetches what waits at once. The last event of a burst always ends in a load that started after it.
 */
import type { Query, QueryClient } from '@tanstack/react-query';

/** Events that arrive together are handled together. */
export const FLUSH_MS = 150;
/** Shortest rest of a query between two loads caused by events. */
export const MIN_GAP_MS = 2_000;
/** Longest rest, however slow the load was. */
export const MAX_GAP_MS = 30_000;
/** A query rests this many times as long as it loaded: a slow list (a board of thousands of tasks) takes ≤ 10 %. */
export const REST_FACTOR = 9;
/** Rest between two loads while nobody sees the tab. */
export const HIDDEN_GAP_MS = 30_000;

export function gapMs(loadMs: number, hidden: boolean): number {
  if (hidden) return HIDDEN_GAP_MS;
  return Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, loadMs * REST_FACTOR));
}

interface Entry {
  query: Query;
  /** A load caused by events (or one it waits for) is running. */
  loading: boolean;
  /** Events came since the last load started. */
  dirty: boolean;
  /** End and duration of the last load. */
  endedAt: number;
  loadMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class LiveRefresh {
  private roots = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly entries = new Map<string, Entry>();
  private stopped = false;

  constructor(
    private readonly client: QueryClient,
    private readonly hidden: () => boolean = () => globalThis.document?.visibilityState === 'hidden',
  ) {}

  /** An event touched the queries under these key roots. */
  touch(roots: Iterable<string>): void {
    if (this.stopped) return;
    for (const r of roots) this.roots.add(r);
    if (this.roots.size > 0) this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** The tab is visible again: what waited out the hidden rest loads as soon as the normal rest allows. */
  shown(): void {
    for (const e of this.entries.values()) if (e.dirty && !e.loading) this.schedule(e);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.flushTimer);
    for (const e of this.entries.values()) clearTimeout(e.timer);
    this.entries.clear();
  }

  private flush(): void {
    this.flushTimer = undefined;
    const roots = this.roots;
    this.roots = new Set();
    const cache = this.client.getQueryCache();
    // Queries dropped from the cache (or replaced after a removal) are forgotten.
    for (const [hash, e] of this.entries) {
      if (cache.get(hash) === e.query) continue;
      clearTimeout(e.timer);
      this.entries.delete(hash);
    }
    for (const query of cache.getAll()) {
      if (!roots.has(String(query.queryKey[0]))) continue;
      // Not shown: only marked stale, it loads when a view needs it.
      if (!query.isActive()) {
        query.invalidate();
        continue;
      }
      let e = this.entries.get(query.queryHash);
      if (!e) {
        e = { query, loading: false, dirty: false, endedAt: -Infinity, loadMs: 0, timer: undefined };
        this.entries.set(query.queryHash, e);
      }
      e.dirty = true;
      if (!e.loading) this.schedule(e);
    }
  }

  private schedule(e: Entry): void {
    clearTimeout(e.timer);
    const wait = e.endedAt + gapMs(e.loadMs, this.hidden()) - Date.now();
    if (wait <= 0) return void this.load(e);
    e.timer = setTimeout(() => void this.load(e), wait);
  }

  private async load(e: Entry): Promise<void> {
    e.timer = undefined;
    // A load that is already running may have read before the event: wait for it, then load once more.
    const joined = e.query.state.fetchStatus === 'fetching';
    e.loading = true;
    e.dirty = joined;
    const start = Date.now();
    await this.client
      .invalidateQueries({ queryKey: e.query.queryKey, exact: true }, { cancelRefetch: false })
      .catch(() => undefined);
    e.loading = false;
    e.endedAt = Date.now();
    e.loadMs = e.endedAt - start;
    if (e.dirty && !this.stopped) this.schedule(e);
  }
}
