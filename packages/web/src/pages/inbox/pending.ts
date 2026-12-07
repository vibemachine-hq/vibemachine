/**
 * Held answers (task VM-930, design VM-928 open question 3 "undo = delayed send"): a click on an option answers at
 * once in the UI, but the request goes out only after the undo window (`UNDO_MS`). Undo drops it, so no run ever sees
 * an answer that was taken back and the master needs no "un-answer". Leaving the page sends what is held at once
 * (`keepalive` on page hide, a plain request when the inbox unmounts).
 */
import { useQueryClient } from '@tanstack/react-query';
import type { InboxItem, MessageAttachment } from '@vibem/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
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

const sendAnswer: Send = async (a) => {
  if (a.attachments?.length && a.taskId) {
    await api.ops.addTaskAttachments({ params: { id: a.taskId }, body: { attachments: a.attachments } });
    // Uploaded: a Retry after a failed answer sends only the answer again.
    delete a.attachments;
  }
  return (await api.ops.answerInboxItem({
    params: { id: a.id },
    body: { ...(a.option ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}) },
  })) as InboxItem;
};

/** Last resort on page hide: a request that outlives the page (cookies go along, same origin). */
function beacon(a: HeldAnswer): void {
  try {
    void fetch(`/api/v1/inbox/${encodeURIComponent(a.id)}/answer`, {
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'idempotency-key': `held-${a.id}-${a.until}` },
      body: JSON.stringify({ ...(a.option ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}) }),
    }).catch(() => undefined);
  } catch {
    // Nothing more to do while the page goes away.
  }
}

export function useHeldAnswers(send: Send = sendAnswer, windowMs = UNDO_MS): HeldAnswers {
  const qc = useQueryClient();
  const [held, setHeld] = useState<ReadonlyMap<string, HeldAnswer>>(() => new Map());
  const ref = useRef(held);
  ref.current = held;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);

  const patch = useCallback((id: string, change: Partial<HeldAnswer> | null) => {
    if (!mounted.current) return;
    setHeld((prev) => {
      const next = new Map(prev);
      const cur = next.get(id);
      if (change === null) next.delete(id);
      else if (cur) next.set(id, { ...cur, ...change });
      return next;
    });
  }, []);

  const fire = useCallback(
    (a: HeldAnswer) => {
      timers.current.delete(a.id);
      patch(a.id, { state: 'sending' });
      send(a).then(
        async (item) => {
          qc.setQueryData(['inbox', 'item', item.id], item);
          patch(a.id, { state: 'sent' });
          // The row stays until the list has the answered item, then the card leaves the open list.
          await Promise.all([
            qc.invalidateQueries({ queryKey: ['inbox'] }),
            qc.invalidateQueries({ queryKey: ['tasks'] }),
          ]);
          patch(a.id, null);
        },
        (e: unknown) => patch(a.id, { state: 'failed', error: errorMessage(e) }),
      );
    },
    [patch, qc, send],
  );

  const hold = useCallback<HeldAnswers['hold']>(
    (a) => {
      const entry: HeldAnswer = { ...a, state: 'waiting', until: Date.now() + windowMs };
      const old = timers.current.get(a.id);
      if (old) clearTimeout(old);
      setHeld((prev) => new Map(prev).set(a.id, entry));
      timers.current.set(
        a.id,
        setTimeout(() => fire(entry), windowMs),
      );
    },
    [fire, windowMs],
  );

  const undo = useCallback(
    (id: string) => {
      const cur = ref.current.get(id);
      if (!cur || (cur.state !== 'waiting' && cur.state !== 'failed')) return;
      const t = timers.current.get(id);
      if (t) clearTimeout(t);
      timers.current.delete(id);
      patch(id, null);
    },
    [patch],
  );

  const retry = useCallback(
    (id: string) => {
      const cur = ref.current.get(id);
      if (cur?.state === 'failed') fire(cur);
    },
    [fire],
  );

  // Leaving: the page goes away (tab closed, reload) → keepalive requests; the inbox unmounts → plain requests.
  useEffect(() => {
    mounted.current = true;
    const flush = () => {
      for (const a of ref.current.values()) {
        if (a.state !== 'waiting') continue;
        const t = timers.current.get(a.id);
        if (t) clearTimeout(t);
        timers.current.delete(a.id);
        // A keepalive body is capped at 64 KiB: an answer with screenshots goes the normal way (best effort).
        if (a.attachments?.length) void send(a).catch(() => undefined);
        else beacon(a);
        ref.current = new Map(ref.current).set(a.id, { ...a, state: 'sending' });
      }
    };
    // `beforeunload` first: a keepalive fetch started only in `pagehide` was sometimes dropped on a navigation
    // (VM-1055); `pagehide` stays the fallback and finds nothing waiting the second time.
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    const pending = timers.current;
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
      mounted.current = false;
      for (const a of ref.current.values()) {
        if (a.state !== 'waiting') continue;
        const t = pending.get(a.id);
        if (t) clearTimeout(t);
        void send(a).then(
          () => void qc.invalidateQueries({ queryKey: ['inbox'] }),
          () => undefined,
        );
      }
      pending.clear();
    };
  }, [qc, send]);

  let latest: HeldAnswer | null = null;
  for (const a of held.values()) {
    if (a.state === 'sent' || a.state === 'sending') continue;
    if (!latest || a.until >= latest.until) latest = a;
  }
  return { held, latest, hold, undo, retry, dismiss: (id) => patch(id, null) };
}
