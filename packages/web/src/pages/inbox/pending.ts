/**
 * Held answers (task VM-930, design VM-928 open question 3 "undo = delayed send"): a click on an option answers at
 * once in the UI, but the request goes out only after the undo window (`UNDO_MS`). Undo drops it, so no run ever sees
 * an answer that was taken back and the master needs no "un-answer". Leaving the page sends what is held at once
 * (`keepalive` when the page is hidden or goes away, a plain request when the inbox unmounts): a phone may end a
 * hidden page without another event (VM-2706).
 */
import { useQueryClient } from '@tanstack/react-query';
import type { InboxItem, MessageAttachment } from '@vibem/shared';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, leavingApi } from '../../lib/api.js';
import { onPageLeave } from '../../lib/pageLeave.js';
import { UNDO_MS } from './answers.js';

export interface HeldAnswer {
  id: string;
  /** null = a text-only answer (an applied suggestion without an option, VM-932). */
  option: string | null;
  text?: string;
  /** "A · Vault secret per environment". */
  label: string;
  /** What the row and toast say before the label (default "Answered"; a bulk resolve says "Resolved", VM-1055). */
  verb?: string;
  /** The undo window this answer is held for (default `UNDO_MS`; bulk actions 10 s, VM-1055). */
  windowMs?: number;
  /** The task key of the card, for the toast ("SH-214 · Undo within 5 s"). */
  where: string | null;
  state: 'waiting' | 'sending' | 'sent' | 'failed';
  error?: string;
  /** When the undo window ends (ms). */
  until: number;
  /**
   * Screenshots of a reason (VM-931): uploaded to the linked task when the answer is sent, not before (Undo); cleared
   * once uploaded.
   */
  attachments?: MessageAttachment[];
  /** The linked task the attachments go to. */
  taskId?: string;
}

export interface HeldAnswers {
  held: ReadonlyMap<string, HeldAnswer>;
  /** The newest answer still waiting or failed: the toast's. */
  latest: HeldAnswer | null;
  hold: (a: Omit<HeldAnswer, 'state' | 'until' | 'error'>) => void;
  undo: (id: string) => void;
  retry: (id: string) => void;
  dismiss: (id: string) => void;
}

type Send = (a: HeldAnswer) => Promise<InboxItem>;

/**
 * The same key for every try of one held answer: a try the system cut off after the master had it is replayed by Retry
 * instead of being refused as answered already.
 */
const keyOf = (a: HeldAnswer) => `held-${a.id}-${a.until}`;

const postAnswer = async (a: HeldAnswer, client = api): Promise<InboxItem> =>
  (await client.ops.answerInboxItem(
    {
      params: { id: a.id },
      body: { ...(a.option ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}) },
    },
    { idempotencyKey: keyOf(a) },
  )) as InboxItem;

const postAttachments = async (a: HeldAnswer, client = api): Promise<void> => {
  if (!a.attachments?.length || !a.taskId) return;
  await client.ops.addTaskAttachments(
    { params: { id: a.taskId }, body: { attachments: a.attachments } },
    { idempotencyKey: `${keyOf(a)}-files` },
  );
  // Uploaded: a Retry after a failed answer sends only the answer again.
  delete a.attachments;
};

const sendAnswer: Send = async (a) => {
  await postAttachments(a);
  return postAnswer(a);
};

/**
 * The page is hidden or goes away: requests that outlive it. The answer does not wait for its screenshots, because the
 * page may be suspended before their upload ends; either one failing leaves the answer to Retry.
 */
const sendLeaving: Send = async (a) => {
  const [answer, files] = await Promise.allSettled([postAnswer(a, leavingApi), postAttachments(a, leavingApi)]);
  if (answer.status === 'rejected') throw answer.reason;
  if (files.status === 'rejected') throw files.reason;
  return answer.value;
};

export interface AnswerHolderOptions {
  send: Send;
  /** Sends with a request that outlives the page (page hidden, closed, reloaded). */
  sendLeaving: Send;
  windowMs?: number;
  /** Every change of the held answers. */
  onChange: (held: ReadonlyMap<string, HeldAnswer>) => void;
  /** After a send: put the answered item in the caches and refresh the lists. */
  onSent: (item: InboxItem) => Promise<unknown>;
}

/** The held answers without React: hold → waiting for the window → sending → sent → gone, or failed (Retry). */
export class AnswerHolder {
  held: ReadonlyMap<string, HeldAnswer> = new Map();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: AnswerHolderOptions) {}

  private set(id: string, next: HeldAnswer | null): void {
    const held = new Map(this.held);
    if (next) held.set(id, next);
    else held.delete(id);
    this.held = held;
    this.opts.onChange(held);
  }

  private patch(id: string, change: Partial<HeldAnswer>): void {
    const cur = this.held.get(id);
    if (cur) this.set(id, { ...cur, ...change });
  }

  private clear(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private fire(a: HeldAnswer, send: Send = this.opts.send): void {
    this.clear(a.id);
    const sending: HeldAnswer = { ...a, state: 'sending' };
    this.set(a.id, sending);
    send(sending).then(
      async (item) => {
        this.patch(a.id, { state: 'sent' });
        // The row stays until the list has the answered item, then the card leaves the open list.
        await this.opts.onSent(item);
        this.set(a.id, null);
      },
      // `sending` knows whether its attachments were uploaded.
      (e: unknown) => this.patch(a.id, { attachments: sending.attachments, state: 'failed', error: errorMessage(e) }),
    );
  }

  private waiting(): HeldAnswer[] {
    return [...this.held.values()].filter((a) => a.state === 'waiting');
  }

  hold(a: Omit<HeldAnswer, 'state' | 'until' | 'error'>): void {
    const windowMs = this.opts.windowMs ?? UNDO_MS;
    const entry: HeldAnswer = { ...a, state: 'waiting', until: Date.now() + windowMs };
    this.clear(a.id);
    this.set(a.id, entry);
    this.timers.set(
      a.id,
      setTimeout(() => this.fire(entry), windowMs),
    );
  }

  undo(id: string): void {
    const cur = this.held.get(id);
    if (cur?.state !== 'waiting' && cur?.state !== 'failed') return;
    this.clear(id);
    this.set(id, null);
  }

  retry(id: string): void {
    const cur = this.held.get(id);
    if (cur?.state === 'failed') this.fire(cur);
  }

  dismiss(id: string): void {
    this.clear(id);
    this.set(id, null);
  }

  /** The page is hidden or goes away: what waits goes out now. It may come back, so the rows follow the send. */
  leave(): void {
    for (const a of this.waiting()) this.fire(a, this.opts.sendLeaving);
  }

  /** The inbox unmounts: what waits goes out now with plain requests. */
  unmount(): void {
    for (const a of this.waiting()) this.fire(a);
  }
}

export function useHeldAnswers(): HeldAnswers {
  const qc = useQueryClient();
  const [held, setHeld] = useState<ReadonlyMap<string, HeldAnswer>>(() => new Map());
  const mounted = useRef(true);
  const [holder] = useState(
    () =>
      new AnswerHolder({
        send: sendAnswer,
        sendLeaving,
        onChange: (h) => {
          if (mounted.current) setHeld(h);
        },
        onSent: (item) => {
          qc.setQueryData(['inbox', 'item', item.id], item);
          return Promise.all([
            qc.invalidateQueries({ queryKey: ['inbox'] }),
            qc.invalidateQueries({ queryKey: ['tasks'] }),
          ]);
        },
      }),
  );
  const [actions] = useState(() => ({
    hold: holder.hold.bind(holder),
    undo: holder.undo.bind(holder),
    retry: holder.retry.bind(holder),
    dismiss: holder.dismiss.bind(holder),
  }));

  useEffect(() => {
    mounted.current = true;
    const off = onPageLeave(() => holder.leave());
    return () => {
      off();
      mounted.current = false;
      holder.unmount();
    };
  }, [holder]);

  let latest: HeldAnswer | null = null;
  for (const a of held.values()) {
    if (a.state === 'sent' || a.state === 'sending') continue;
    if (!latest || a.until >= latest.until) latest = a;
  }
  return { held, latest, ...actions };
}
