/**
 * Loads a run's transcript (task 65): pages of `GET /runs/:id/transcript` (normalised events, plus the raw lines
 * reduced to tool results / ids / todo lists), then live `run.event` batches from the events socket. A batch that does
 * not continue the loaded seqs (missed events) triggers a page fetch from the cursor instead. Raw lines are folded and
 * dropped, so memory holds events and results only. Framework-free; `useRunTranscript` wraps it for React.
 */
import { emptyFacts, foldRaw, type RawFacts, type TranscriptItem } from './model.js';

export interface TranscriptPageResponse {
  items: ({ seq: number; at: string; events: TranscriptItem['events'] } | { seq: number; at: string; line: string })[];
  last_seq: number;
  next_after_seq: number | null;
}

export type FetchPage = (q: {
  format: 'normalized' | 'raw';
  after_seq: number;
  limit: number;
}) => Promise<TranscriptPageResponse>;

export interface TranscriptSnapshot {
  items: TranscriptItem[];
  facts: RawFacts;
  /** Bumped whenever `facts` changed (it is mutated in place). */
  factsVersion: number;
  /** The first pages are still loading. */
  loading: boolean;
  error: unknown;
  /** Reads the transcript again after a failed read (VM-2091: the Retry beside the error). */
  retry: () => Promise<void>;
}

/** Normalised entries per page; the API caps `limit` at 5000. */
export const PAGE = 1000;
/** Raw lines per page (lines can be large: tool results with images). */
export const RAW_PAGE = 300;
/** Delay before raw lines of a live batch are fetched (tool results arrive in their own lines, batched). */
export const RAW_DELAY_MS = 1200;

export class TranscriptLoader {
  private items: TranscriptItem[] = [];
  private facts = emptyFacts();
  private factsVersion = 0;
  private loading = true;
  private error: unknown = null;
  /** Highest normalised seq covered (also seqs without events). */
  private cursor = 0;
  private running: { normalized: boolean; raw: boolean } = { normalized: false, raw: false };
  private again: { normalized: boolean; raw: boolean } = { normalized: false, raw: false };
  private rawTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private snap: TranscriptSnapshot;

  constructor(
    private readonly fetchPage: FetchPage,
    private readonly onChange: () => void,
    private readonly opts: { raw?: boolean } = {},
  ) {
    this.snap = this.make();
  }

  private make(): TranscriptSnapshot {
    return {
      items: this.items,
      facts: this.facts,
      factsVersion: this.factsVersion,
      loading: this.loading,
      error: this.error,
      retry: this.retry,
    };
  }

  private changed(): void {
    if (this.stopped) return;
    this.snap = this.make();
    this.onChange();
  }

  snapshot(): TranscriptSnapshot {
    return this.snap;
  }

  /** Loads everything stored so far (and the raw facts). */
  async start(): Promise<void> {
    await Promise.all([this.load('normalized'), this.opts.raw === false ? null : this.load('raw')]);
  }

  /** After a failed read: clears the error and loads again from the cursor (what was read stays). */
  readonly retry = async (): Promise<void> => {
    if (this.stopped) return;
    this.error = null;
    if (this.items.length === 0) this.loading = true;
    this.changed();
    await this.start();
  };

  stop(): void {
    this.stopped = true;
    clearTimeout(this.rawTimer);
  }

  /** Fetches pages after the cursor until the stored end; concurrent calls coalesce into one more round. */
  async load(format: 'normalized' | 'raw'): Promise<void> {
    if (this.running[format]) {
      this.again[format] = true;
      return;
    }
    this.running[format] = true;
    try {
      do {
        this.again[format] = false;
        await this.round(format);
      } while (this.again[format] && !this.stopped);
      if (format === 'normalized' && this.loading) {
        this.loading = false;
        this.changed();
      }
    } catch (err) {
      this.error = err;
      this.loading = false;
      this.changed();
    } finally {
      this.running[format] = false;
    }
  }

  private async round(format: 'normalized' | 'raw'): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const after = format === 'raw' ? this.facts.lastSeq : this.cursor;
      const page = await this.fetchPage({ format, after_seq: after, limit: format === 'raw' ? RAW_PAGE : PAGE });
      if (this.stopped) return;
      if (format === 'raw') {
        for (const it of page.items) if ('line' in it) foldRaw(this.facts, it.seq, it.at, it.line);
        const end = page.next_after_seq ?? page.last_seq;
        if (end > this.facts.lastSeq) this.facts.lastSeq = end;
        this.factsVersion++;
      } else {
        const fresh = page.items.filter((it): it is TranscriptItem => 'events' in it && it.seq > this.cursor);
        if (fresh.length) this.items = [...this.items, ...fresh];
        this.cursor = Math.max(this.cursor, page.next_after_seq ?? page.last_seq, fresh.at(-1)?.seq ?? 0);
        if (this.error) this.error = null;
      }
      this.changed();
      if (page.next_after_seq === null || page.items.length === 0) return;
    }
  }

  /** A live `run.event` payload `{run_id, entries[{seq, at, events}]}` of this run. */
  live(entries: readonly { seq: number; at: string; events?: TranscriptItem['events'] }[]): void {
    if (this.stopped || entries.length === 0) return;
    const sorted = [...entries].sort((a, b) => a.seq - b.seq);
    if (this.running.normalized || sorted[0]!.seq > this.cursor + 1) {
      // Missed entries (or a page is loading): read them from the store instead.
      void this.load('normalized');
    } else {
      const fresh = sorted.filter((e) => e.seq > this.cursor);
      if (fresh.length) {
        const withEvents = fresh.filter((e) => (e.events?.length ?? 0) > 0) as TranscriptItem[];
        if (withEvents.length) this.items = [...this.items, ...withEvents];
        this.cursor = fresh.at(-1)!.seq;
        this.changed();
      }
    }
    if (this.opts.raw !== false && this.rawTimer === undefined) {
      this.rawTimer = setTimeout(() => {
        this.rawTimer = undefined;
        void this.load('raw');
      }, RAW_DELAY_MS);
    }
  }
}
