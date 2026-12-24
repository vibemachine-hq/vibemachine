// The chat header's requests button (task VM-1363): the session's armed follow-ups and the requests that wait for the
// owner, without scrolling the chat for their cards. The badge counts what waits for the owner (grey: armed
// follow-ups alone); a panel with the open requests and a jump to their card, each follow-up's condition in words,
// instruction, created and expiry and a Cancel, and the follow-ups that
// fired, expired or were cancelled in the last 7 days (collapsed). The list is the chat's own request query, which
// every live run event refreshes (SSE), so the panel follows arming, firing and cancelling as they happen.
import {
  chatRequestNeedsMe,
  needsMeKindLabel,
  type ChatRequest,
  type ChatRequestFollowUpAnswer,
  type ChatRequestFollowUpSpec,
  type ChatRequestKind,
} from '@vibem/shared';
import { AlarmClock, ArrowDownToLine, ListChecks } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { useNow } from '../lib/pageClock.js';
import { fullTime, messageFullTime, messageTime } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { useChatRequests, useRequestActions } from './chatRequestParts.js';
import { followUpWhenLabel } from './FollowUpRequestCard.js';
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
  /** The orange badge: what waits for the owner. Armed follow-ups need nothing from them (VM-2762). */
  count: number;
}

/** What the panel lists of a chat's requests. */
export function requestsPanel(items: readonly ChatRequest[], now = Date.now()): RequestsPanel {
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
  return { followUps, open, recent, count: open.length };
}

/** `in 12 min`, `in 5 h`, `in 3 d`; `now` once it is due. */
export function untilText(iso: string, now = Date.now()): string {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  if (m <= 0) return 'now';
  if (m < 60) return `in ${m} min`;
  if (m < 48 * 60) return `in ${Math.round(m / 60)} h`;
  return `in ${Math.round(m / 1440)} d`;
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
 * revealed first (mounted), then the card is centred and flashed. False when the card is not in this chat.
 */
async function jumpTo(id: string): Promise<boolean> {
  const find = () => document.getElementById(`chat-request-${id}`);
  // Always through the list: it scrolls to the row (mounting it) and the chat stops following its end.
  revealRow(`chat-request-${id}`);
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

export function RequestsButton({ runId }: { runId: string }) {
  const requests = useChatRequests(runId);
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
  const panel = requestsPanel(requests.data ?? [], now);
  // Nothing armed, open or recent: no button (the bar stays as it was).
  if (panel.count === 0 && panel.followUps.length === 0 && panel.recent.length === 0) return null;
  // Nothing for the owner, only armed follow-ups: their number in grey, under their own icon.
  const waits = panel.count === 0 && panel.followUps.length > 0;
  const label = `Follow-ups and requests: ${panel.followUps.length} follow-ups armed, ${panel.open.length} requests waiting for you`;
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
          className="absolute top-full right-2 z-30 mt-1 flex max-h-[min(70vh,32rem)] w-[26rem] max-w-[calc(100%-1rem)] flex-col gap-3 overflow-y-auto rounded-lg border border-bd bg-s1 p-3 text-[12px] shadow-xl"
        >
          <RequestsPanelBody
            panel={panel}
            now={now}
            onJump={(id) => void jumpTo(id).then((ok) => ok && setOpen(false))}
          />
        </div>
      ) : null}
    </div>
  );
}

/** The panel's lists (VM-1363): open requests with Show, armed follow-ups with Cancel, recent ones collapsed. */
export function RequestsPanelBody({
  panel,
  now,
  onJump,
}: {
  panel: RequestsPanel;
  now: number;
  onJump: (id: string) => void;
}) {
  return (
    <>
      {panel.open.length ? (
        <section aria-label="Open requests" className="flex min-w-0 flex-col gap-1.5">
          <h3 className="text-[11px] tracking-wide text-tx3 uppercase">{`Open requests (${panel.open.length})`}</h3>
          {panel.open.map((r) => (
            <OpenRow key={r.id} request={r} onJump={() => onJump(r.id)} />
          ))}
        </section>
      ) : null}
      <section aria-label="Armed follow-ups" className="flex min-w-0 flex-col gap-2">
        <h3 className="text-[11px] tracking-wide text-tx3 uppercase">{`Follow-ups (${panel.followUps.length})`}</h3>
        {panel.followUps.length ? (
          panel.followUps.map((r) => <FollowUpRow key={r.id} request={r} now={now} />)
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

function FollowUpRow({ request, now }: { request: ChatRequest; now: number }) {
  const spec = request.spec as ChatRequestFollowUpSpec;
  const { dismiss, busy, error } = useRequestActions(request);
  return (
    <article
      data-testid="chat-requests-follow-up"
      className="flex min-w-0 flex-col gap-1 rounded-md border border-bd bg-s2/40 px-2 py-1.5"
    >
      <p className="flex min-w-0 items-start gap-1.5">
        <AlarmClock size={13} className="mt-0.5 shrink-0 text-tx3" aria-hidden="true" />
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere] text-tx">{followUpWhenLabel(spec.when)}</span>
      </p>
      <p
        className="line-clamp-3 min-w-0 [overflow-wrap:anywhere] whitespace-pre-line text-tx2"
        title={plain(spec.instruction)}
      >
        {plain(spec.instruction)}
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-tx3">
        <span>
          {'armed '}
          <time dateTime={request.created_at} title={messageFullTime(request.created_at)}>
            {messageTime(request.created_at)}
          </time>
        </span>
        <span>
          {'· stops waiting '}
          <time dateTime={request.expires_at} title={fullTime(request.expires_at)}>
            {untilText(request.expires_at, now)}
          </time>
        </span>
        <Button
          disabled={busy}
          onClick={() => dismiss.mutate()}
          title="Cancel the follow-up: the session is told it will not fire"
          className="ml-auto"
        >
          Cancel
        </Button>
      </div>
      {error ? (
        <p role="alert" className="min-w-0 text-red [overflow-wrap:anywhere]">
          {errorMessage(error)}
        </p>
      ) : null}
    </article>
  );
}

function OpenRow({ request, onJump }: { request: ChatRequest; onJump: () => void }) {
  return (
    <div data-testid="chat-requests-open" className="flex min-w-0 items-center gap-2">
      <Pill tone="blue">{kindLabel(request.kind)}</Pill>
      <span className="min-w-0 flex-1 truncate text-tx" title={titleOf(request)}>
        {titleOf(request)}
      </span>
      <button
        type="button"
        onClick={onJump}
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ac hover:bg-s2 max-md:py-1.5"
        title="Show its card in the chat"
      >
        <ArrowDownToLine size={12} aria-hidden="true" />
        Show
      </button>
    </div>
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
