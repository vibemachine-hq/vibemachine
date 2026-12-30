// Confirmation requests of one kind as one card (task VM-3125): calls a session made close together to the same
// operation. Every call is an inbox item of its own; the card lists them exactly, answers the ticked ones one by one and
// shows each one's own result. A call that joins after the card was shown starts unticked, so Approve never covers a
// call the owner did not see.
import type { Confirmation, ConfirmationCard as Card, InboxItem } from '@vibem/shared';
import { hideMarkers } from '@vibem/shared/light';
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { listInboxAll } from '../lib/inbox.js';
import { useNow } from '../lib/pageClock.js';
import { Button, INPUT } from '../pages/controls.js';
import { messageFullTime, messageTime, plural } from '../ui/format.js';
import { ErrorLine } from '../ui/kit.js';
import {
  cardSettled,
  cardWaits,
  confirmationOutcome,
  confirmationParts,
  Outcome,
  timeLeft,
  useRefreshConfirmations,
} from './ConfirmationCard.js';
import { Markdown } from './markdown.js';
import { useDropResolved, useRequestDraft } from './requestDraft.js';

/** What the card needs of a call; `asked_again_at` undefined = no Ask again here. */
export type BatchCall = Pick<
  Card,
  'id' | 'title' | 'context' | 'hash' | 'state' | 'created_at' | 'expires_at' | 'answer' | 'result' | 'reason'
> & { asked_again_at?: Card['asked_again_at'] | undefined };

export interface Ticks {
  /** The calls the card has shown as its own; empty = not shown yet. */
  known: string[];
  /** Those of them the owner unticked. */
  off: string[];
}

/** The ticked ones of the calls that wait: all the card started with, and later ones only once ticked. */
export function tickedCalls(waiting: readonly string[], t: Ticks): string[] {
  return waiting.filter((id) => (t.known.length === 0 || t.known.includes(id)) && !t.off.includes(id));
}

/** Ticks or unticks calls; the others keep their state. */
export function setTicked(waiting: readonly string[], t: Ticks, ids: readonly string[], on: boolean): Ticks {
  const known = t.known.length ? t.known : [...waiting];
  return {
    known: [...new Set([...known, ...(on ? ids : [])])],
    off: on ? t.off.filter((id) => !ids.includes(id)) : [...new Set([...t.off, ...ids])],
  };
}

/** The request's body on one line, from the inbox card's text; empty for a call without one. */
export function callBody(context: string): string {
  const m = /\n```json\n([\s\S]*?)\n```/.exec(context.split('\n---\n')[0]!);
  return m ? m[1]!.replace(/\s*\n\s*/g, ' ').trim() : '';
}

export function ConfirmationBatch({
  group,
  calls,
  ready = true,
  head,
  corner,
  opened = null,
  onAnswered,
}: {
  group: string;
  /** Oldest first. */
  calls: readonly BatchCall[];
  /** False while the calls are still loading: nothing can be answered yet. */
  ready?: boolean;
  /** First line, before the time (the project in the Inbox). */
  head?: ReactNode;
  corner?: ReactNode;
  /** The call whose exact request starts open (a link to its item). */
  opened?: string | null;
  onAnswered?: () => void;
}) {
  const now = useNow(15_000);
  const refresh = useRefreshConfirmations();
  const [draft, setDraft] = useRequestDraft(group, () => ({
    known: [] as string[],
    off: [] as string[],
    rejecting: false,
    reason: '',
  }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Answered here; the lists follow a moment later.
  const [sent, setSent] = useState<readonly string[]>([]);
  const waiting = calls.filter((c) => cardWaits(c, now) && !sent.includes(c.id)).map((c) => c.id);
  useDropResolved(group, !ready || waiting.length > 0);
  const pin = ready && draft.known.length === 0 && waiting.length > 0;
  useEffect(() => {
    if (pin) setDraft((s) => (s.known.length ? s : { ...s, known: waiting }));
  });
  const ticked = tickedCalls(waiting, draft);
  const answer = useMutation({
    mutationFn: async (v: { ids: string[]; option: 'approve' | 'reject'; text?: string }) => {
      const failed: Record<string, string> = {};
      setErrors({});
      // One after another: each is an answer of its own, and a refused one leaves the others as they are.
      for (const id of v.ids) {
        try {
          await api.ops.answerInboxItem({
            params: { id },
            body: { option: v.option, ...(v.text ? { text: v.text } : {}) },
          });
          setSent((s) => [...s, id]);
        } catch (err) {
          failed[id] = errorMessage(err);
        }
      }
      setErrors(failed);
    },
    onSettled: () => {
      setDraft((s) => ({ ...s, rejecting: false, reason: '' }));
      refresh();
      onAnswered?.();
    },
  });
  const busy = answer.isPending || !ready;
  const first = calls[0];
  if (!first) return null;
  const titleId = `chat-batch-${group}`;
  const waits = waiting.length > 0;
  const soonest = calls
    .filter((c) => waiting.includes(c.id))
    .map((c) => c.expires_at)
    .sort()[0];
  return (
    <section
      data-testid="confirmation-batch"
      data-asks={waits || undefined}
      data-inbox-card={group}
      tabIndex={-1}
      aria-labelledby={titleId}
      className={`relative min-w-0 rounded-lg border bg-s1 px-3 py-2.5 ${waits ? 'border-l-[3px] border-ac' : 'border-bd'}`}
      style={waits ? { background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' } : undefined}
    >
      {corner}
      <p className={`flex flex-wrap items-center gap-x-1.5 text-[11px] text-tx3 ${corner ? 'pr-16' : ''}`}>
        <ShieldAlert size={13} aria-hidden="true" className={`shrink-0 ${waits ? 'text-ac' : ''}`} />
        <span>{waits ? 'Needs your confirmation · ' : 'Confirmation · '}</span>
        {head}
        <time dateTime={first.created_at} title={messageFullTime(first.created_at)}>
          {messageTime(first.created_at)}
        </time>
        {soonest && ready ? (
          <span title={`Not executed after ${messageFullTime(soonest)}`}>{`· ${timeLeft(soonest, now)}`}</span>
        ) : null}
      </p>
      <h3 id={titleId} className="mt-1 text-[14px] font-semibold [overflow-wrap:anywhere] text-tx">
        {`${confirmationParts({ exec: null, title: first.title }).action} · ${plural(calls.length, 'call')}`}
      </h3>
      {waiting.length > 1 ? (
        <label className="mt-1.5 flex w-fit items-center gap-2 text-[12px] text-tx2 max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-ac"
            checked={ticked.length === waiting.length}
            ref={(el) => {
              if (el) el.indeterminate = ticked.length > 0 && ticked.length < waiting.length;
            }}
            disabled={busy}
            onChange={(e) => {
              const on = e.target.checked;
              setDraft((s) => ({ ...s, ...setTicked(waiting, s, waiting, on) }));
            }}
          />
          All that wait
        </label>
      ) : null}
      <ul className="mt-1 divide-y divide-bd">
        {calls.map((c) => (
          <CallRow
            key={c.id}
            call={c}
            now={now}
            waits={waiting.includes(c.id)}
            sending={sent.includes(c.id) && cardWaits(c, now)}
            joined={waiting.includes(c.id) && draft.known.length > 0 && !draft.known.includes(c.id)}
            ticked={ticked.includes(c.id)}
            disabled={busy}
            opened={opened === c.id}
            error={errors[c.id]}
            onTick={(on) => setDraft((s) => ({ ...s, ...setTicked(waiting, s, [c.id], on) }))}
          />
        ))}
      </ul>
      {waits && draft.rejecting ? (
        <form
          className="mt-2 flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const text = draft.reason.trim();
            if (!busy && ticked.length) answer.mutate({ ids: ticked, option: 'reject', ...(text ? { text } : {}) });
          }}
        >
          <input
            aria-label="Why reject (optional)"
            className={`${INPUT} flex-[1_1_16rem]`}
            maxLength={1000}
            placeholder="Why not? Optional; the session gets this."
            value={draft.reason}
            disabled={busy}
            onChange={(e) => {
              const reason = e.target.value;
              setDraft((s) => ({ ...s, reason }));
            }}
          />
          <Button kind="danger" type="submit" disabled={busy || !ticked.length}>
            {`Reject ${ticked.length}`}
          </Button>
          <Button disabled={busy} onClick={() => setDraft((s) => ({ ...s, rejecting: false }))}>
            Back
          </Button>
        </form>
      ) : waits ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            kind="primary"
            disabled={busy || !ticked.length}
            title="Runs exactly the ticked calls, each once, right away"
            onClick={() => answer.mutate({ ids: ticked, option: 'approve' })}
          >
            {ticked.length === waiting.length && ticked.length > 1
              ? `Approve all ${ticked.length}`
              : ['Approve', ticked.length || ''].join(' ').trim()}
          </Button>
          <Button disabled={busy || !ticked.length} onClick={() => setDraft((s) => ({ ...s, rejecting: true }))}>
            {ticked.length ? `Reject ${ticked.length}…` : 'Reject…'}
          </Button>
          {ticked.length < waiting.length ? (
            <span className="text-[12px] text-tx3">
              {ticked.length ? 'Only the ticked calls; the others keep waiting.' : 'Tick the calls to answer.'}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function CallRow({
  call,
  now,
  waits,
  sending,
  joined,
  ticked,
  disabled,
  opened,
  error,
  onTick,
}: {
  call: BatchCall;
  now: number;
  waits: boolean;
  sending: boolean;
  joined: boolean;
  ticked: boolean;
  disabled: boolean;
  opened: boolean;
  error: string | undefined;
  onTick: (on: boolean) => void;
}) {
  const { action, target } = confirmationParts({ exec: null, title: call.title });
  const name = target ?? action;
  const body = callBody(call.context);
  const outcome = waits || sending ? null : confirmationOutcome(call, now);
  return (
    <li data-testid="confirmation-batch-call" className="flex min-w-0 items-start gap-2 py-2">
      {waits ? (
        <label className="flex shrink-0 items-center justify-center max-md:-m-2 max-md:size-11">
          <input
            type="checkbox"
            aria-label={name}
            className="size-4 accent-ac md:mt-0.5"
            checked={ticked}
            disabled={disabled}
            onChange={(e) => onTick(e.target.checked)}
          />
        </label>
      ) : null}
      <div className="min-w-0 flex-1">
        <p id={`chat-request-${call.id}`} className="text-[13px] font-semibold [overflow-wrap:anywhere] text-tx">
          {name}
          {joined ? <span className="ml-1.5 text-[11px] font-normal text-yellow">added later</span> : null}
        </p>
        {body ? (
          <p className="mt-0.5 line-clamp-[10] font-mono text-[11.5px] leading-[17px] [overflow-wrap:anywhere] text-tx2">
            {body}
          </p>
        ) : null}
        {sending ? <p className="mt-1 text-[12px] text-tx3">Answered…</p> : null}
        {outcome ? <Outcome card={call} outcome={outcome} /> : null}
        {error ? <ErrorLine className="mt-1 text-[12px]">{error}</ErrorLine> : null}
        <details open={opened} className="mt-1 min-w-0 text-[12px]">
          <summary className="cursor-pointer text-tx3 hover:text-tx max-md:min-h-11 max-md:content-center">
            {`The exact request${call.hash ? ` · ${call.hash}` : ''}`}
          </summary>
          <Markdown text={hideMarkers(call.context)} className="mt-1 text-tx2 [overflow-wrap:anywhere]" breaks />
        </details>
      </div>
    </li>
  );
}

/** An inbox item as a call of the card; its state is read apart (`GET /confirmations/:id`). */
export function batchCall(item: InboxItem, c: Confirmation | undefined): BatchCall {
  return {
    id: item.id,
    title: item.title,
    context: item.context,
    hash: c?.hash ?? '',
    // Closed without an answer: never ran.
    state: c?.state ?? (item.status === 'open' || item.answer ? 'pending' : 'rejected'),
    created_at: item.created_at,
    expires_at: c?.expires_at ?? new Date(Date.parse(item.created_at) + 86_400_000).toISOString(),
    answer: item.answer
      ? { option: item.answer.option ?? null, text: item.answer.text ?? null, at: item.answer.at }
      : null,
    result: c?.result ?? null,
    reason: c?.reason ?? null,
  };
}

/** The card from the inbox items of a batch (Inbox, Needs me, the bar above a chat): the whole batch, answered ones too. */
export function InboxConfirmationBatch({
  items,
  ...rest
}: { items: readonly InboxItem[] } & Omit<Parameters<typeof ConfirmationBatch>[0], 'calls' | 'ready'>) {
  const all = useQuery({
    queryKey: ['inbox', 'batch', rest.group],
    queryFn: async () =>
      (await listInboxAll<InboxItem>({ group: rest.group }, 200)).items.filter((i) => i.gate === 'confirm'),
  });
  const whole = [...(all.data ?? items)].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
  );
  const states = useQueries({
    queries: whole.map((i) => ({
      queryKey: ['inbox', 'confirmation', i.id],
      queryFn: async () => (await api.ops.getConfirmation({ params: { id: i.id }, query: {} })) as Confirmation,
      refetchInterval: (q: { state: { data?: Confirmation | undefined } }) =>
        i.answer?.option === 'approve' && q.state.data && !cardSettled(q.state.data) ? 2000 : false,
    })),
  });
  return (
    <>
      <ConfirmationBatch
        {...rest}
        calls={whole.map((i, n) => batchCall(i, states[n]?.data))}
        ready={!!all.data && states.every((s) => !s.isPending)}
      />
      {all.error ? <ErrorLine className="mt-1 text-[12px]">{errorMessage(all.error)}</ErrorLine> : null}
    </>
  );
}
