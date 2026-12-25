/**
 * Held bulk actions (task VM-1055, design VM-928 artboard 10 and README "Undo"): after the confirmation the selected
 * cards show as answered with Undo, but `POST /inbox/bulk` goes out only after the bulk undo window (10 s). Undo sends
 * nothing (the whole batch from the toast, one card from its row). Leaving the page sends what is held at once
 * (`keepalive` when the page is hidden or goes away, a plain request when the inbox unmounts) — like single answers
 * (`pending.ts`).
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  bulkStep,
  INBOX_BULK_LABELS,
  INBOX_BULK_MAX,
  type InboxBulkAction,
  type InboxBulkResult,
  type InboxItem,
} from '@vibem/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, leavingApi } from '../../lib/api.js';
import { onPageLeave } from '../../lib/pageLeave.js';
import { answerLabel, cardControls } from './answers.js';
import type { HeldAnswer } from './pending.js';

/** The bulk undo window (design VM-928: 5 s for one answer, 10 s for bulk). */
export const BULK_UNDO_MS = 10_000;

export interface BulkRequest {
  action: InboxBulkAction;
  ids: string[];
  reason?: string;
  /** Names the batch in the `Idempotency-Key` of its calls: Retry of a call whose reply was lost replays it. */
  key?: string;
}

export interface HeldBulk extends BulkRequest {
  /**
   * Per item the action applies to, what it gets ("Answered" "A · Vault secret per environment", "Resolved" ""): the
   * answered rows. `ids` also has the selected items it skips (the result names them).
   */
  labels: Readonly<Record<string, BulkItemLabel>>;
  state: 'waiting' | 'sending' | 'failed';
  error?: string;
  /** When the undo window ends (ms). */
  until: number;
  /** Which batch (a newer one may be held while this one is still being sent). */
  seq: number;
}

export interface BulkItemLabel {
  verb: string;
  label: string;
}

/** What a bulk action does to one card, for its answered row: the option it picks, else what the action does. */
export function bulkItemLabel(item: InboxItem, action: InboxBulkAction, reason?: string | null): BulkItemLabel {
  const step = bulkStep(item, action, reason);
  if (step.outcome === 'apply' && step.option) {
    return { verb: 'Answered', label: answerLabel(cardControls(item), step.option) };
  }
  return { verb: BULK_VERB[action], label: '' };
}

const BULK_VERB: Record<InboxBulkAction, string> = {
  acknowledge: 'Acknowledged',
  accept_recommended: 'Accepted',
  resolve: 'Resolved',
  discuss: 'Sent to the controller',
};

/** The result of a sent bulk action with the reason it went out with: Retry sends the same one again (VM-2657). */
export type BulkOutcome = InboxBulkResult & { reason?: string };

export type Send = (b: BulkRequest) => Promise<BulkOutcome>;

/** What Retry of a result sends: the items that failed, with the same action and reason. */
export function retryRequest(r: BulkOutcome): BulkRequest {
  return {
    action: r.action,
    ids: r.results.filter((x) => x.outcome === 'failed').map((x) => x.id),
    ...(r.reason ? { reason: r.reason } : {}),
  };
}

/** A result whose Retry went through only for the items in `done` (VM-2995): those no longer count as failed. */
export function withoutSent(r: BulkOutcome, done: readonly string[]): BulkOutcome {
  const sent = new Set(done);
  const results = r.results.filter((x) => !sent.has(x.id));
  return { ...r, results, failed: results.filter((x) => x.outcome === 'failed').length };
}

const outcomeOf = (b: BulkRequest, parts: readonly InboxBulkResult[]): BulkOutcome => ({
  ...mergeBulkResults(b.action, parts),
  ...(b.reason ? { reason: b.reason } : {}),
});

/** One `POST /inbox/bulk` (at most `INBOX_BULK_MAX` ids). */
const postBulk =
  (client: typeof api): Send =>
  (b) =>
    client.ops.bulkInboxItems(
      { body: { action: b.action, ids: b.ids, ...(b.reason ? { reason: b.reason } : {}) } },
      b.key ? { idempotencyKey: `${b.key}-${b.ids[0]}` } : {},
    ) as Promise<InboxBulkResult>;

/** `ids` in pieces of at most `size` (the master takes `INBOX_BULK_MAX` per call, VM-2068). */
export function bulkChunks(ids: readonly string[], size = INBOX_BULK_MAX): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** The results of several calls of one action as one. */
export function mergeBulkResults(action: InboxBulkAction, parts: readonly InboxBulkResult[]): InboxBulkResult {
  const runIds = [...new Set(parts.flatMap((p) => p.run_ids ?? []))];
  return {
    action,
    dry_run: parts.some((p) => p.dry_run),
    applied: parts.reduce((n, p) => n + p.applied, 0),
    skipped: parts.reduce((n, p) => n + p.skipped, 0),
    failed: parts.reduce((n, p) => n + p.failed, 0),
    results: parts.flatMap((p) => p.results),
    ...(runIds.length ? { run_ids: runIds } : {}),
  };
}

/** A chunked send of which only some pieces went through: `done` were applied, the rest was not. */
export class BulkPartialError extends Error {
  constructor(
    readonly done: readonly string[],
    override readonly cause: unknown,
  ) {
    super(`${done.length} sent; the rest not: ${errorMessage(cause)}`);
  }
}

/**
 * A bulk action of any size (VM-2068): pieces of at most `INBOX_BULK_MAX` ids, one after the other, results merged.
 * A failure on the first piece throws as is; a later one throws `BulkPartialError` naming what was already sent.
 */
export async function sendInChunks(
  b: BulkRequest,
  one: Send = postBulk(api),
  size = INBOX_BULK_MAX,
): Promise<BulkOutcome> {
  const parts: InboxBulkResult[] = [];
  const done: string[] = [];
  for (const ids of bulkChunks(b.ids, size)) {
    try {
      parts.push(await one({ ...b, ids }));
    } catch (e) {
      if (!done.length) throw e;
      throw new BulkPartialError(done, e);
    }
    done.push(...ids);
  }
  return outcomeOf(b, parts);
}

const sendBulk: Send = (b) => sendInChunks(b);

/**
 * The same for a page that is hidden or goes away (VM-2706): every piece starts at once, because the page may be
 * suspended before the first one is answered.
 */
export async function sendAllAtOnce(
  b: BulkRequest,
  one: Send = postBulk(leavingApi),
  size = INBOX_BULK_MAX,
): Promise<BulkOutcome> {
  const chunks = bulkChunks(b.ids, size);
  const settled = await Promise.allSettled(chunks.map((ids) => one({ ...b, ids })));
  const parts = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failed = settled.find((r) => r.status === 'rejected');
  if (!failed) return outcomeOf(b, parts);
  if (!parts.length) throw failed.reason;
  const done = chunks.filter((_, i) => settled[i]!.status === 'fulfilled').flat();
  throw new BulkPartialError(done, failed.reason);
}

export interface HeldBulkActions {
  held: HeldBulk | null;
  /** Holds a confirmed bulk action; one still waiting is sent at once first. */
  hold: (b: BulkRequest & { labels: Record<string, BulkItemLabel> }) => void;
  /** Drops the whole batch: nothing is sent. */
  undo: () => void;
  /** Takes one card out of the batch (the batch goes on without it; the last one out drops it). */
  undoItem: (id: string) => void;
  /** Sends a failed batch again. */
  retry: () => void;
  dismiss: () => void;
  /** The answered row of a held card, shaped like a held single answer. */
  rowOf: (id: string) => HeldAnswer | null;
  /** The toast of the batch (null when nothing waits or failed). */
  toast: HeldAnswer | null;
}

export interface BulkHolderOptions {
  send: Send;
  /** Sends with requests that outlive the page (page hidden, closed, reloaded). */
  sendLeaving?: Send;
  windowMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** Every change of the held batch. */
  onChange: (b: HeldBulk | null) => void;
  /** A sent batch's result (after the lists were refreshed). */
  onResult: (r: BulkOutcome) => void;
  /** After a send: refresh what it changed. */
  refresh?: () => Promise<unknown>;
}

/**
 * The held batch without React (VM-1055): hold → waiting for the window → sending → gone (result) or failed (Retry);
 * Undo before the send drops it; a page that is hidden or goes away sends it with a keepalive request, unmount with a
 * plain one.
 */
export class BulkHolder {
  held: HeldBulk | null = null;
  private timer: unknown = null;
  private seq = 0;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: BulkHolderOptions) {
    this.windowMs = opts.windowMs ?? BULK_UNDO_MS;
    this.now = opts.now ?? Date.now;
  }

  private set(next: HeldBulk | null): void {
    this.held = next;
    this.opts.onChange(next);
  }

  private clear(): void {
    if (this.timer !== null)
      (this.opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  private arm(ms: number): void {
    this.clear();
    this.timer = (this.opts.setTimer ?? setTimeout)(() => {
      this.timer = null;
      if (this.held?.state === 'waiting') this.fire(this.held);
    }, ms);
  }

  private fire(b: HeldBulk, send: Send = this.opts.send): void {
    this.clear();
    const sending: HeldBulk = { ...b, state: 'sending' };
    this.set(sending);
    send(b).then(
      async (r) => {
        await this.opts.refresh?.();
        // Another batch may have been held meanwhile: only this one ends.
        if (this.held?.seq === b.seq) this.set(null);
        this.opts.onResult(r);
      },
      (e: unknown) => {
        if (this.held?.seq !== b.seq) return;
        if (e instanceof BulkPartialError) {
          // Retry sends only what did not go out; the sent part shows once the lists refresh.
          const done = new Set(e.done);
          const labels = Object.fromEntries(Object.entries(b.labels).filter(([id]) => !done.has(id)));
          this.set({ ...b, ids: b.ids.filter((id) => !done.has(id)), labels, state: 'failed', error: errorMessage(e) });
          void this.opts.refresh?.();
          return;
        }
        this.set({ ...b, state: 'failed', error: errorMessage(e) });
      },
    );
  }

  hold(b: BulkRequest & { labels: Record<string, BulkItemLabel> }): void {
    if (this.held?.state === 'waiting') this.fire(this.held);
    const until = this.now() + this.windowMs;
    const seq = ++this.seq;
    this.set({ ...b, state: 'waiting', until, seq, key: `held-bulk-${until}-${seq}` });
    this.arm(this.windowMs);
  }

  undo(): void {
    if (!this.held || this.held.state === 'sending') return;
    this.clear();
    this.set(null);
  }

  undoItem(id: string): void {
    const cur = this.held;
    if (!cur || cur.state === 'sending' || !(id in cur.labels)) return;
    const { [id]: _gone, ...labels } = cur.labels;
    // Nothing left the action applies to (the rest would be skipped anyway): nothing to send.
    if (!Object.keys(labels).length) {
      this.undo();
      return;
    }
    // The window keeps its end; the timer reads the batch when it fires.
    this.set({ ...cur, ids: cur.ids.filter((x) => x !== id), labels });
  }

  retry(): void {
    if (this.held?.state === 'failed') this.fire(this.held);
  }

  dismiss(): void {
    if (this.held?.state === 'failed') this.set(null);
  }

  /** The page is hidden or goes away: a waiting batch goes out now. It may come back, so the rows follow the send. */
  leave(): void {
    if (this.held?.state === 'waiting') this.fire(this.held, this.opts.sendLeaving ?? sendAllAtOnce);
  }

  /** The inbox unmounts: a waiting batch goes out now (no state updates any more). */
  unmount(): void {
    const b = this.held;
    this.clear();
    if (b?.state !== 'waiting') return;
    this.held = { ...b, state: 'sending' };
    void this.opts.send(b).then(
      () => void this.opts.refresh?.(),
      () => undefined,
    );
  }
}

export function useHeldBulk(
  onResult: (r: BulkOutcome) => void,
  send: Send = sendBulk,
  windowMs = BULK_UNDO_MS,
): HeldBulkActions {
  const qc = useQueryClient();
  const [held, setHeld] = useState<HeldBulk | null>(null);
  const result = useRef(onResult);
  result.current = onResult;
  const mounted = useRef(true);
  const [holder] = useState(
    () =>
      new BulkHolder({
        send,
        windowMs,
        onChange: (b) => {
          if (mounted.current) setHeld(b);
        },
        onResult: (r) => result.current(r),
        refresh: () =>
          Promise.all([qc.invalidateQueries({ queryKey: ['inbox'] }), qc.invalidateQueries({ queryKey: ['tasks'] })]),
      }),
  );
  useEffect(() => {
    mounted.current = true;
    const off = onPageLeave(() => holder.leave());
    return () => {
      off();
      mounted.current = false;
      holder.unmount();
    };
  }, [holder]);

  const rowOf = (id: string): HeldAnswer | null => {
    const l = held?.labels[id];
    if (!held || !l) return null;
    return {
      id,
      option: null,
      verb: l.verb,
      label: l.label,
      where: null,
      state: held.state,
      until: held.until,
      windowMs,
      ...(held.error ? { error: held.error } : {}),
    };
  };
  const n = held ? Object.keys(held.labels).length : 0;
  const toast: HeldAnswer | null =
    held && held.state !== 'sending'
      ? {
          id: 'bulk',
          option: null,
          verb: `${INBOX_BULK_LABELS[held.action]}:`,
          label: `${n} ${n === 1 ? 'item' : 'items'}`,
          where: null,
          state: held.state,
          until: held.until,
          windowMs,
          ...(held.error ? { error: held.error } : {}),
        }
      : null;
  return {
    held,
    hold: useCallback((b) => holder.hold(b), [holder]),
    undo: useCallback(() => holder.undo(), [holder]),
    undoItem: useCallback((id: string) => holder.undoItem(id), [holder]),
    retry: useCallback(() => holder.retry(), [holder]),
    dismiss: useCallback(() => holder.dismiss(), [holder]),
    rowOf,
    toast,
  };
}
