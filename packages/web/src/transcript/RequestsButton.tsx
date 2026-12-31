// The chat header's requests button (task VM-1363): the session's armed follow-ups and the requests that wait for the
// owner, without scrolling the chat for their cards. The badge counts what waits for the owner (grey: armed
// follow-ups alone); a panel with a line for each open request and follow-up (its condition in words, instruction and
// end, a Cancel) that leads to its card, and the follow-ups that
// fired, expired or were cancelled in the last 7 days (collapsed). The list is the chat's own request query, which
// every live run event refreshes (SSE), so the panel follows arming, firing and cancelling as they happen.
import {
  chatRequestNeedsMe,
  needsMeKindLabel,
  type ChatRequest,
  type ChatRequestFollowUpAnswer,
  type ChatRequestFollowUpSpec,
  type ChatRequestKind,
  type ConfirmationCard,
  type ControllerEvent,
} from '@vibem/shared';
import { AlarmClock, ListChecks, ShieldAlert, Workflow, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { useNow } from '../lib/pageClock.js';
import { clock, fullTime, messageFullTime, messageTime, plural, shortDay } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { useChatRequests, useRequestActions } from './chatRequestParts.js';
import {
  cardWaits,
  confirmationCards,
  confirmationDetail,
  confirmationParts,
  confirmationTitle,
  timeLeft,
  useRunConfirmations,
} from './ConfirmationCard.js';
import { followUpWhenLabel } from './FollowUpRequestCard.js';
import { useWorkerEvents } from './WorkerEventCard.js';
import { revealRow } from './VirtualList.js';
import { useBackCloses } from '../ui/backClose.js';

/** How far back the panel's "recent" section reaches. */
export const RECENT_DAYS = 7;

/** A request kind's name, the same as on Needs me (VM-2762). */
const kindLabel = (kind: ChatRequestKind) => needsMeKindLabel(`chat:${kind}`);

export interface RequestsPanel {
  /** Armed follow-ups, the one firing soonest first (time-based) else the oldest. */
  followUps: ChatRequest[];
  /** Requests waiting for the owner, oldest first. */
  open: ChatRequest[];
  /** Follow-ups that fired, expired or were cancelled in the last {@link RECENT_DAYS} days, newest first. */
  recent: ChatRequest[];
  /** Calls of the session that wait for the owner's confirmation (VM-3111), oldest first. */
  confirmations: ConfirmationCard[];
  /** Requests from runs the controller left to the owner (VM-3159), oldest first. */
  fromRuns: ControllerEvent[];
  /** The orange badge: what waits for the owner. Armed follow-ups need nothing from them (VM-2762). */
  count: number;
}

/** What the panel lists of a chat's requests. */
export function requestsPanel(
  items: readonly ChatRequest[],
  now = Date.now(),
  cards: readonly ConfirmationCard[] = [],
  events: readonly ControllerEvent[] = [],
): RequestsPanel {
  const confirmations = cards.filter((c) => cardWaits(c, now));
  const fromRuns = events.filter((e) => e.state === 'needs_you');
  const pending = items.filter((r) => r.state === 'pending');
  const fireAt = (r: ChatRequest) => {
    const when = (r.spec as ChatRequestFollowUpSpec).when;
    return 'at' in when && typeof when.at === 'string' ? when.at : '9999';
  };
  const followUps = pending
    .filter((r) => r.kind === 'follow_up')
    .sort((a, b) => fireAt(a).localeCompare(fireAt(b)) || a.created_at.localeCompare(b.created_at));
  const open = pending.filter(chatRequestNeedsMe);
  const since = now - RECENT_DAYS * 86_400_000;
  const recent = items
    .filter((r) => r.kind === 'follow_up' && r.state !== 'pending')
    .filter((r) => Date.parse(r.resolved_at ?? r.created_at) >= since)
    .sort((a, b) => (b.resolved_at ?? b.created_at).localeCompare(a.resolved_at ?? a.created_at));
  return {
    followUps,
    open,
    recent,
    confirmations,
    fromRuns,
    count: open.length + confirmations.length + fromRuns.length,
  };
}

/** When a follow-up ends unfired: `until 19:00` today, `until 30 Dec` on another day, never the year: it ends within days (VM-2816). */
export function endsText(iso: string, now = Date.now()): string {
  const today = new Date(iso).toDateString() === new Date(now).toDateString();
  return `until ${today ? clock(iso) : shortDay(iso, Date.parse(iso))}`;
}

/** The result line of a follow-up that no longer waits. */
export function recentResult(r: ChatRequest): { label: string; tone: Tone; text: string } {
  if (r.state === 'answered') {
    const answer = r.answer as ChatRequestFollowUpAnswer | null;
    const result = answer?.results?.[0];
    const text = [answer?.note, result ? `result: ${result.status}${result.note ? ` — ${result.note}` : ''}` : '']
      .filter(Boolean)
      .join(' · ');
    return answer?.met === false
      ? { label: 'cannot happen', tone: 'yellow', text }
      : { label: 'fired', tone: 'teal', text: text || 'no result reported yet' };
  }
  return { label: r.state, tone: 'gray', text: r.summary ?? '' };
}

/** Markdown as plain text for a clamped preview: emphasis and code markers out (the card renders it in full). */
export const plain = (md: string) => md.replace(/(\*\*|__|`)/g, '').replace(/^#{1,6}\s+/gm, '');

const titleOf = (r: ChatRequest) => {
  const spec = r.spec as { title?: string };
  if (spec.title) return spec.title;
  if (r.kind === 'follow_up') return `Follow-up: ${followUpWhenLabel((r.spec as ChatRequestFollowUpSpec).when)}`;
  return kindLabel(r.kind);
};

/**
 * Scrolls the request's card into view (its title carries the id). A long transcript is windowed: the card's row is
 * revealed first (mounted), then the card is centred and flashed. False when the card is not in this chat. `row`: the
 * first call of the batch it is shown in (VM-3125), whose id names the row.
 */
async function jumpTo(id: string, row = id): Promise<boolean> {
  const find = () => document.getElementById(`chat-request-${id}`);
  // Always through the list: it scrolls to the row (mounting it) and the chat stops following its end.
  revealRow(`chat-request-${row}`);
  for (let i = 0; i < 10 && !find(); i++) await new Promise((r) => requestAnimationFrame(r));
  const el = find();
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  (el.closest('section') ?? el).animate?.(
    [{ boxShadow: '0 0 0 3px var(--ac)' }, { boxShadow: '0 0 0 3px transparent' }],
    1500,
  );
  return true;
}

/** The button's name and tooltip: what is armed and what waits, without the parts that are zero (VM-2926). */
export function requestsLabel(armed: number, waiting: number): string {
  const parts = [
    armed ? `${plural(armed, 'follow-up')} armed` : null,
    waiting ? `${plural(waiting, 'request')} waiting for you` : null,
  ].filter(Boolean);
  return ['Follow-ups and requests', parts.join(', ')].filter(Boolean).join(': ');
}

export function RequestsButton({ runId }: { runId: string }) {
  const requests = useChatRequests(runId);
  const cards = useRunConfirmations(runId);
  // The chat's own query: a chat that gets no requests from runs leaves it off.
  const events = useWorkerEvents(runId, false);
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  useBackCloses(open, () => setOpen(false));
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  // The panel fits the space below its top, above a fixed bar (the phone's bottom navigation): scrolls inside.
  const panelEl = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const el = panelEl.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      let bottom = window.innerHeight;
      for (const nav of document.querySelectorAll('nav')) {
        const r = nav.getBoundingClientRect();
        if (getComputedStyle(nav).position === 'fixed' && r.height > 0 && r.top > top) bottom = Math.min(bottom, r.top);
      }
      setMaxHeight(Math.max(160, Math.min(512, bottom - top - 8)));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [open]);
  const own = (cards.data ?? []).filter((c) => c.run_id === runId);
  const rowOf = (id: string) => confirmationCards(own).find((calls) => calls.some((c) => c.id === id))?.[0].id;
  const panel = requestsPanel(requests.data ?? [], now, own, events.data);
  // Nothing armed, open or recent: no button (the bar stays as it was).
  if (panel.count === 0 && panel.followUps.length === 0 && panel.recent.length === 0) return null;
  // Nothing for the owner, only armed follow-ups: their number in grey, under their own icon.
  const waits = panel.count === 0 && panel.followUps.length > 0;
  const label = requestsLabel(panel.followUps.length, panel.count);
  return (
    <div ref={root} className="shrink-0">
      <button
        type="button"
        data-testid="chat-requests-button"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setOpen(!open)}
        className={`inline-flex h-7 items-center gap-1 rounded-md border px-1.5 text-[11px] hover:bg-s2 max-md:h-9 ${
          panel.count ? 'border-ac/50 text-ac' : 'border-bd text-tx3'
        }`}
      >
        {waits ? <AlarmClock size={14} aria-hidden="true" /> : <ListChecks size={14} aria-hidden="true" />}
        {panel.count || waits ? (
          <span data-testid="chat-requests-count" className="font-mono">
            {panel.count || panel.followUps.length}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Follow-ups and requests"
          data-testid="chat-requests-panel"
          ref={panelEl}
          style={maxHeight ? { maxHeight } : undefined}
          className="absolute top-full right-2 z-30 mt-1 flex max-h-[min(70vh,32rem)] w-[26rem] max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-lg border border-bd bg-s1 text-[12px] shadow-xl"
        >
          {/* The fade says that the list goes on below; on this inner box, so the panel keeps its edge and shadow. */}
          <div className="vm-scroll-fade-y flex min-h-0 flex-col gap-3 overflow-y-auto p-3">
            <RequestsPanelBody
              panel={panel}
              now={now}
              onJump={(id) =>
                jumpTo(id, rowOf(id)).then((ok) => {
                  if (ok) setOpen(false);
                  return ok;
                })
              }
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The panel's lists (VM-1363): open requests and armed follow-ups, a line each that leads to its card (VM-2816), the
 * follow-ups with Cancel; recent ones collapsed.
 */
export function RequestsPanelBody({
  panel,
  now,
  onJump,
}: {
  panel: RequestsPanel;
  now: number;
  /** Shows the request's card; false when it is not in this chat (an earlier session's). */
  onJump: (id: string) => Promise<boolean>;
}) {
  return (
    <>
      {panel.confirmations.length ? (
        <section aria-label="Confirmations" className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-[11px] tracking-wide text-tx3 uppercase">
            {`Needs your confirmation (${panel.confirmations.length})`}
          </h3>
          {panel.confirmations.map((c) => (
            <ConfirmationRow key={c.id} card={c} now={now} onJump={() => void onJump(c.id)} />
          ))}
        </section>
      ) : null}
      {panel.fromRuns.length ? (
        <section aria-label="Requests from runs" className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-[11px] tracking-wide text-tx3 uppercase">
            {`Requests from runs that need you (${panel.fromRuns.length})`}
          </h3>
          {panel.fromRuns.map((e) => (
            <button
              key={e.id}
              type="button"
              data-testid="chat-requests-from-run"
              onClick={() => void onJump(e.id)}
              title={`${e.title}\nShow its card in the chat`}
              className={ROW}
            >
              <Workflow size={13} className="shrink-0 text-ac" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-tx">{e.title}</span>
            </button>
          ))}
        </section>
      ) : null}
      {panel.open.length ? (
        <section aria-label="Open requests" className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-[11px] tracking-wide text-tx3 uppercase">{`Open requests (${panel.open.length})`}</h3>
          {panel.open.map((r) => (
            <OpenRow key={r.id} request={r} onJump={() => void onJump(r.id)} />
          ))}
        </section>
      ) : null}
      <section aria-label="Armed follow-ups" className="flex min-w-0 flex-col gap-0.5">
        <h3 className="text-[11px] tracking-wide text-tx3 uppercase">{`Follow-ups (${panel.followUps.length})`}</h3>
        {panel.followUps.length ? (
          panel.followUps.map((r) => <FollowUpRow key={r.id} request={r} now={now} onJump={() => onJump(r.id)} />)
        ) : (
          <p className="text-tx3">None armed.</p>
        )}
      </section>
      {panel.recent.length ? (
        <details className="min-w-0" data-testid="chat-requests-recent">
          <summary className="cursor-pointer text-[11px] tracking-wide text-tx3 uppercase">
            {`Recent (${panel.recent.length}, last ${RECENT_DAYS} days)`}
          </summary>
          <ul className="mt-1.5 flex min-w-0 flex-col gap-1.5">
            {panel.recent.map((r) => (
              <RecentRow key={r.id} request={r} />
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

/** A line of the panel that is a button as a whole: past the text on both sides, 44 px high on phones. */
const ROW = '-mx-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-start hover:bg-s2 max-md:min-h-11';

function FollowUpRow({ request, now, onJump }: { request: ChatRequest; now: number; onJump: () => Promise<boolean> }) {
  const spec = request.spec as ChatRequestFollowUpSpec;
  const { dismiss, busy, error } = useRequestActions(request);
  // An earlier session's follow-up has no card here: the line opens to its whole text instead.
  const [whole, setWhole] = useState(false);
  const when = followUpWhenLabel(spec.when);
  const instruction = plain(spec.instruction);
  const times = `Set ${fullTime(request.created_at)}, waits until ${fullTime(request.expires_at)}`;
  return (
    <article data-testid="chat-requests-follow-up" className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          onClick={() => (whole ? setWhole(false) : void onJump().then((ok) => setWhole(!ok)))}
          title={`${when}\n${instruction}\n${times}`}
          className={`${ROW} flex-1`}
        >
          <AlarmClock size={13} className="shrink-0 text-tx3" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-tx2">
            <span className="font-semibold text-tx">{when}</span>
            {` ${instruction}`}
          </span>
          <time dateTime={request.expires_at} className="shrink-0 text-[11px] text-tx3">
            {endsText(request.expires_at, now)}
          </time>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => dismiss.mutate()}
          aria-label={`Cancel the follow-up: ${when}`}
          title="Cancel the follow-up: the session is told it will not fire"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-red disabled:opacity-50 max-md:size-11"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      {whole ? (
        <div className="flex min-w-0 flex-col gap-0.5 pb-1 pl-[21px] [overflow-wrap:anywhere] text-tx2">
          <p className="font-semibold text-tx">{when}</p>
          <p className="whitespace-pre-line">{instruction}</p>
          <p className="text-[11px] text-tx3">{times}</p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="min-w-0 text-red [overflow-wrap:anywhere]">
          {errorMessage(error)}
        </p>
      ) : null}
    </article>
  );
}

/** Several calls often share a title (`Run a command as root on pi`): the second line tells them apart (VM-3113). */
function ConfirmationRow({ card, now, onJump }: { card: ConfirmationCard; now: number; onJump: () => void }) {
  const title = confirmationTitle(card);
  const { action, target } = confirmationParts(card);
  const detail = confirmationDetail(card);
  return (
    <button
      type="button"
      data-testid="chat-requests-confirmation"
      onClick={onJump}
      title={[title, card.exec?.command ?? card.why, 'Show its card in the chat'].filter(Boolean).join('\n')}
      className={ROW}
    >
      <ShieldAlert size={13} className="shrink-0 self-start mt-0.5 text-ac" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere] text-tx">{action}</span>
          <span className="shrink-0 text-[11px] text-tx3">{timeLeft(card.expires_at, now)}</span>
        </span>
        {/* On its own line and never cut: rows of the same action differ only here (VM-3115). */}
        {target ? <span className="font-semibold [overflow-wrap:anywhere] text-tx">{target}</span> : null}
        {detail ? (
          <span
            className={`line-clamp-2 text-[11px] [overflow-wrap:anywhere] text-tx2 ${card.exec ? 'font-mono' : ''}`}
          >
            {detail}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function OpenRow({ request, onJump }: { request: ChatRequest; onJump: () => void }) {
  const title = titleOf(request);
  return (
    <button
      type="button"
      data-testid="chat-requests-open"
      onClick={onJump}
      title={`${title}\nShow its card in the chat`}
      className={ROW}
    >
      <Pill tone="blue">{kindLabel(request.kind)}</Pill>
      <span className="min-w-0 flex-1 truncate text-tx">{title}</span>
    </button>
  );
}

function RecentRow({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestFollowUpSpec;
  const res = recentResult(request);
  return (
    <li data-testid="chat-requests-recent-item" className="flex min-w-0 flex-col gap-0.5">
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <Pill tone={res.tone}>{res.label}</Pill>
        <span className="min-w-0 [overflow-wrap:anywhere] text-tx">{followUpWhenLabel(spec.when)}</span>
        {request.resolved_at ? (
          <time
            dateTime={request.resolved_at}
            title={messageFullTime(request.resolved_at)}
            className="text-[11px] text-tx3"
          >
            {messageTime(request.resolved_at)}
          </time>
        ) : null}
      </p>
      {res.text ? <p className="min-w-0 [overflow-wrap:anywhere] text-tx2">{res.text}</p> : null}
    </li>
  );
}
