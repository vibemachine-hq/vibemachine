// A call of this session that needs the owner's confirmation (task VM-3111), e.g. a command as root on a node: the
// inbox item itself as a card in the chat, at the moment the session asked. Approve and Reject answer the inbox item, so
// both places always agree; then the card follows the call: running, its result (exit code, job, output), rejected or
// expired. Ask again on an expired card only tells the session to make the call again.
import { CONFIRMATION_FINAL, type ConfirmationCard as Card } from '@vibem/shared';
import { hideMarkers } from '@vibem/shared/light';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, ShieldAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { useEventListener } from '../lib/events.js';
import { useNow } from '../lib/pageClock.js';
import { Button, INPUT } from '../pages/controls.js';
import { messageFullTime, messageTime } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { Markdown } from './markdown.js';
import type { Block } from './model.js';
import { useDropResolved, useRequestDraft } from './requestDraft.js';

/** Under `runs` so live run events refresh it. */
export const runConfirmationsKey = (runId: string) => ['runs', runId, 'confirmations'] as const;

const POLL_MS = 2000;

/** Nothing more will change: final, and a job it started has ended. */
export const cardSettled = (c: Pick<Card, 'state' | 'result'>): boolean =>
  CONFIRMATION_FINAL.has(c.state) && !(c.result?.job_id && !c.result.job_status);

/** Whether it waits for the owner (an answer given elsewhere counts at once, before the master acted on it). */
export const cardWaits = (c: Pick<Card, 'state' | 'answer' | 'expires_at'>, now = Date.now()): boolean =>
  c.state === 'pending' && !c.answer && Date.parse(c.expires_at) > now;

/** A session's confirmations (a controller's also the open ones of its chat's ended sessions); null = none. */
export function useRunConfirmations(runId: string | null) {
  const qc = useQueryClient();
  useEventListener((e) => {
    if (runId && (e.type.startsWith('inbox.') || e.type === 'job.finished')) {
      void qc.invalidateQueries({ queryKey: runConfirmationsKey(runId) });
    }
  });
  return useQuery({
    queryKey: runConfirmationsKey(runId ?? ''),
    queryFn: async () => (await api.ops.getRunConfirmations({ params: { id: runId! } })).items as Card[],
    enabled: runId !== null,
    // Between the answer and the outcome; an open card is refreshed by its inbox event.
    refetchInterval: (q) => ((q.state.data ?? []).some((c) => !cardSettled(c) && !cardWaits(c)) ? POLL_MS : false),
  });
}

/** A session's calls by card: those of one batch together (VM-3125), at the place of its first. Oldest first. */
export function confirmationCards(items: readonly Card[]): [Card, ...Card[]][] {
  const cards: [Card, ...Card[]][] = [];
  const batches = new Map<string, [Card, ...Card[]]>();
  for (const c of items) {
    const batch = c.group ? batches.get(c.group) : undefined;
    if (batch) batch.push(c);
    else {
      const card: [Card, ...Card[]] = [c];
      cards.push(card);
      if (c.group) batches.set(c.group, card);
    }
  }
  return cards;
}

/** Transcript blocks of a session's confirmations, at the time each was asked; a batch at that of its last call. */
export function confirmationBlocks(items: readonly Card[]): Block[] {
  return confirmationCards(items).map((calls) => ({
    type: 'confirmation' as const,
    // The prefix of every card in the chat: the header's requests panel jumps to it.
    key: `chat-request-${calls[0].id}`,
    seq: -1,
    at: calls.at(-1)!.created_at,
    calls,
  }));
}

/** What the card asks, in one line. */
export function confirmationTitle(c: Pick<Card, 'exec' | 'title'>): string {
  if (!c.exec) return c.title;
  return c.exec.as === 'host' ? `Run a command as root on ${c.exec.node}` : `Run a command on ${c.exec.node}`;
}

/**
 * The title split before the target it ends with (`Confirm: Remove a repo from a project` + `shop / lib`), so a list
 * can cut a long action and still show the target (VM-3115). The master writes no parenthesis into the action.
 */
export function confirmationParts(c: Pick<Card, 'exec' | 'title'>): { action: string; target: string | null } {
  const title = confirmationTitle(c);
  const m = c.exec ? null : /^([^(]+) \((.+)\)$/s.exec(title);
  return m ? { action: m[1]!, target: m[2]! } : { action: title, target: null };
}

/** What tells it apart from others of the same title in a list, on one line: the command, else the session's reason. */
export function confirmationDetail(c: Pick<Card, 'exec' | 'why'>): string {
  return (c.exec?.command ?? c.why ?? '').replace(/\s+/g, ' ').trim();
}

/** `1 h 58 min left`, `4 min left`, `under a minute left`. */
export function timeLeft(expiresAt: string, now: number): string {
  const min = Math.floor((Date.parse(expiresAt) - now) / 60_000);
  if (min < 1) return 'under a minute left';
  return min < 60 ? `${min} min left` : `${Math.floor(min / 60)} h ${min % 60} min left`;
}

/** The state after the answer (or without one): a pill and a line. */
export function confirmationOutcome(
  c: Pick<Card, 'state' | 'answer' | 'expires_at' | 'result' | 'reason'>,
  now = Date.now(),
): { label: string; tone: Tone; text: string } | null {
  if (cardWaits(c, now)) return null;
  const r = c.result;
  switch (c.state) {
    case 'pending':
      if (c.answer) {
        return c.answer.option === 'approve'
          ? { label: 'approved', tone: 'blue', text: 'Starting…' }
          : { label: 'rejected', tone: 'gray', text: c.answer.text ?? '' };
      }
      return { label: 'expired', tone: 'yellow', text: 'Nobody answered in time. It was not executed.' };
    case 'running':
      return { label: 'running', tone: 'blue', text: 'Approved; the call is running…' };
    case 'done': {
      if (!r?.job_id) return { label: 'done', tone: 'green', text: 'Approved and executed.' };
      if (!r.job_status) return { label: 'running', tone: 'blue', text: 'Approved; the job is running…' };
      const code = typeof r.exit_code === 'number' ? `Exit code ${r.exit_code}` : `Job ${r.job_status}`;
      return r.job_status === 'succeeded'
        ? { label: 'done', tone: 'green', text: code }
        : { label: r.job_status, tone: 'red', text: code };
    }
    case 'failed': {
      const e = (r?.body as { error?: { message?: unknown } } | null | undefined)?.error?.message;
      const why = typeof e === 'string' ? e : (c.reason ?? (r ? `HTTP ${r.status}` : ''));
      return { label: 'failed', tone: 'red', text: `Approved, but the call failed${why ? `: ${why}` : ''}` };
    }
    case 'rejected':
      return { label: 'rejected', tone: 'gray', text: c.answer ? (c.answer.text ?? '') : (c.reason ?? '') };
    case 'expired':
      return { label: 'expired', tone: 'yellow', text: 'Nobody answered in time. It was not executed.' };
    case 'invalid':
      return { label: 'not executed', tone: 'red', text: c.reason ?? '' };
  }
}

export function ConfirmationCard({ card }: { card: Card }) {
  useDropResolved(card.id, card.state === 'pending');
  const now = useNow(15_000);
  const waits = cardWaits(card, now);
  const outcome = confirmationOutcome(card, now);
  const titleId = `chat-request-${card.id}`;
  const root = card.exec?.as === 'host';
  return (
    <section
      data-testid="confirmation-card"
      data-state={waits ? 'waiting' : outcome?.label}
      data-asks={waits || undefined}
      aria-labelledby={titleId}
      className={`max-w-[72ch] min-w-0 rounded-lg border bg-s1 px-3 py-2.5 ${waits ? 'border-l-[3px] border-ac' : 'border-bd'}`}
      style={waits ? { background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))' } : undefined}
    >
      <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-tx3">
        <ShieldAlert size={13} aria-hidden="true" className={`shrink-0 ${waits ? 'text-ac' : ''}`} />
        <span>{waits ? 'Needs your confirmation · ' : 'Confirmation · '}</span>
        <time dateTime={card.created_at} title={messageFullTime(card.created_at)}>
          {messageTime(card.created_at)}
        </time>
        {waits ? (
          <span data-testid="confirmation-left" title={`Not executed after ${messageFullTime(card.expires_at)}`}>
            {`· ${timeLeft(card.expires_at, now)}`}
          </span>
        ) : null}
      </p>
      <h3 id={titleId} className="mt-1 text-[14px] font-semibold [overflow-wrap:anywhere] text-tx">
        {confirmationTitle(card)}
      </h3>
      {card.exec ? (
        <>
          <p className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
            <Pill tone={root ? 'red' : 'gray'}>{root ? 'root on the host' : 'node user, no root'}</Pill>
            <Pill tone="tx2" wrap>{`node ${card.exec.node}`}</Pill>
          </p>
          <Command text={card.exec.command} />
        </>
      ) : null}
      {card.why ? (
        <p className="mt-2 text-[13px] [overflow-wrap:anywhere] whitespace-pre-line text-tx">
          <span className="text-tx3">Why: </span>
          {card.why}
        </p>
      ) : waits ? (
        <p className="mt-2 text-[12px] text-tx3">The session gave no reason.</p>
      ) : null}
      {outcome ? <Outcome card={card} outcome={outcome} /> : <Answer card={card} root={root} />}
      <details className="mt-2 min-w-0 text-[12px]">
        <summary className="cursor-pointer text-tx3 hover:text-tx max-md:min-h-11 max-md:content-center">
          {`The exact request · ${card.hash}`}
        </summary>
        <Markdown text={hideMarkers(card.context)} className="mt-1 text-tx2 [overflow-wrap:anywhere]" breaks />
      </details>
    </section>
  );
}

/** Longer commands start folded, with their first lines. */
const FOLD_CHARS = 240;
const FOLD_LINES = 4;

function Command({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n');
  const long = text.length > FOLD_CHARS || lines.length > FOLD_LINES;
  const head = lines.slice(0, FOLD_LINES).join('\n').slice(0, FOLD_CHARS);
  return (
    <>
      <pre
        aria-label="Command"
        className="mt-1.5 max-h-80 overflow-auto rounded-md border border-bd bg-s2 px-2 py-1.5 font-mono text-[12px] leading-[18px] whitespace-pre-wrap text-tx [overflow-wrap:anywhere]"
      >
        {long && !open ? `${head}…` : text}
      </pre>
      {long ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-0.5 text-[12px] text-blue hover:underline max-md:min-h-11"
        >
          {open ? 'Show less' : `Show the full command (${text.length} characters)`}
        </button>
      ) : null}
    </>
  );
}

export function useRefreshConfirmations() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'runs' && q.queryKey[2] === 'confirmations' });
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['needs-me'] });
  };
}

/** Approve and Reject: the answer of the inbox item, with the Inbox's own checks. */
function Answer({ card, root }: { card: Card; root: boolean }) {
  const refresh = useRefreshConfirmations();
  const [{ rejecting, reason }, setDraft] = useRequestDraft(card.id, () => ({ rejecting: false, reason: '' }));
  const [clicked, setClicked] = useState(false);
  const answer = useMutation({
    mutationFn: (v: { option: 'approve' | 'reject'; text?: string }) =>
      api.ops.answerInboxItem({ params: { id: card.id }, body: v }),
    // Also after a refusal: it was answered elsewhere or expired meanwhile.
    onSettled: refresh,
  });
  // Until the card shows the answer, a second click must not send another.
  const busy = answer.isPending || answer.isSuccess;
  return (
    <>
      {rejecting ? (
        <form
          className="mt-2.5 flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) answer.mutate({ option: 'reject', ...(reason.trim() ? { text: reason.trim() } : {}) });
          }}
        >
          <input
            aria-label="Why reject (optional)"
            className={`${INPUT} flex-[1_1_16rem]`}
            maxLength={1000}
            placeholder="Why not? Optional; the session gets this."
            value={reason}
            disabled={busy}
            autoFocus={clicked}
            onChange={(e) => {
              const next = e.target.value;
              setDraft((s) => ({ ...s, reason: next }));
            }}
          />
          <Button kind="danger" type="submit" disabled={busy}>
            Reject
          </Button>
          <Button disabled={busy} onClick={() => setDraft((s) => ({ ...s, rejecting: false }))}>
            Back
          </Button>
        </form>
      ) : (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            kind={root ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => answer.mutate({ option: 'approve' })}
            title="Runs exactly this call once, right away"
          >
            {root ? 'Approve and run as root' : 'Approve'}
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              setClicked(true);
              setDraft((s) => ({ ...s, rejecting: true }));
            }}
          >
            Reject…
          </Button>
        </div>
      )}
      <CardError error={answer.error} />
    </>
  );
}

/** The outcome of a call; `asked_again_at` undefined = without Ask again (the Inbox). */
export function Outcome({
  card,
  outcome,
}: {
  card: Pick<Card, 'id' | 'result'> & { asked_again_at?: Card['asked_again_at'] | undefined };
  outcome: NonNullable<ReturnType<typeof confirmationOutcome>>;
}) {
  const refresh = useRefreshConfirmations();
  const again = useMutation({
    mutationFn: () => api.ops.askConfirmationAgain({ params: { id: card.id } }),
    onSettled: refresh,
  });
  const job = card.result?.job_id;
  const tail = card.result?.output_tail;
  return (
    <div className="mt-2 min-w-0">
      <p role="status" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-tx2">
        <Pill tone={outcome.tone}>{outcome.label}</Pill>
        {outcome.text ? <span className="min-w-0 [overflow-wrap:anywhere]">{outcome.text}</span> : null}
        {job ? (
          <Link
            to={`/jobs?job=${encodeURIComponent(job)}`}
            className="inline-flex items-center gap-1 text-[12px] text-blue hover:underline max-md:min-h-11"
          >
            Open job <ExternalLink size={12} aria-hidden="true" />
          </Link>
        ) : null}
      </p>
      {tail ? (
        <details className="mt-1.5 min-w-0 text-[12px]">
          <summary className="cursor-pointer text-tx2 hover:text-tx max-md:min-h-11 max-md:content-center">
            Last output
          </summary>
          <Pre>{tail}</Pre>
        </details>
      ) : null}
      {outcome.label === 'expired' && card.asked_again_at !== undefined ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {card.asked_again_at ? (
            <span className="text-[12px] text-tx3">
              {`Asked again ${messageTime(card.asked_again_at)}: the session makes the call anew if it is still right.`}
            </span>
          ) : (
            <>
              <Button disabled={again.isPending || again.isSuccess} onClick={() => again.mutate()}>
                Ask again
              </Button>
              <span className="text-[12px] text-tx3">Tells the session; nothing runs without your approval.</span>
            </>
          )}
        </div>
      ) : null}
      <CardError error={again.error} />
    </div>
  );
}

function Pre({ children }: { children: ReactNode }) {
  return (
    <pre
      aria-label="Last output"
      className="mt-1 max-h-60 overflow-auto rounded-md border border-bd bg-s2 px-2 py-1 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
    >
      {children}
    </pre>
  );
}

function CardError({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="mt-1 min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
      {errorMessage(error)}
    </p>
  );
}
