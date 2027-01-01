/**
 * Requests from runs in a controller's chat (task VM-3159, SPEC §10 "Requests from runs"): each is one card with its own
 * thread. The controller's turns on it leave the conversation and show in the card; neighbouring cards that need nothing
 * of the owner are one row.
 */
import type { ControllerEvent } from '@vibem/shared';
import type { Block, WorkerCard } from './model.js';
import { mergeByTime } from './owner.js';

type EventsBlock = Extract<Block, { type: 'worker_events' }>;

/** Part of the owner's conversation: it needs or needed them, or finished something they asked for. */
export const forOwner = (e: Pick<ControllerEvent, 'needs_owner_at' | 'tell_owner'>): boolean =>
  e.needs_owner_at !== null || e.tell_owner;

/** Cards only of runs and the controller: "My conversation" leaves them out. */
export const quietCards = (b: Block): boolean => b.type === 'worker_events' && !b.cards.some((c) => forOwner(c.event));

/** What asks the owner stays in the conversation, also when the controller sent it while it worked on a request. */
const ASKS: ReadonlySet<Block['type']> = new Set(['chat_request', 'chat_asked', 'confirmation']);

/** How long before the message its turn's first line may be stamped: the node and the master have their own clocks. */
const CLOCK_SLACK_MS = 5000;

/** Where a card stands: at what the owner reads there, else where the controller got it. */
function cardAt(e: ControllerEvent, gotAt: string | undefined): string {
  if (e.tell_owner && e.settled_at) return e.settled_at;
  return e.needs_owner_at ?? gotAt ?? e.started_at ?? e.created_at;
}

/**
 * Takes the turns on `events` out of a session's `blocks` and puts the cards in. A turn runs from the message that
 * brought the request to its result, or to the next message: what follows a message of the owner answers them.
 */
export function placeWorkerEvents(blocks: readonly Block[], events: readonly ControllerEvent[]): Block[] {
  if (events.length === 0) return [...blocks];
  const steps = new Map<string, Block[]>(events.map((e) => [e.id, []]));
  const gotAt = new Map<string, string>();
  const rest: Block[] = [];
  let open: Block[] | null = null;
  let ended: { steps: Block[]; seq: number } | null = null;
  for (const b of blocks) {
    if (b.type === 'owner') {
      const own = b.eventId ? steps.get(b.eventId) : undefined;
      if (!own) {
        if (!b.dropped) open = null;
        rest.push(b);
      } else if (!b.dropped) {
        const before = rest.at(-1);
        if (before?.type === 'session' && Date.parse(b.at) - Date.parse(before.at) < CLOCK_SLACK_MS) {
          own.push(rest.pop()!);
        }
        if (!gotAt.has(b.eventId!)) gotAt.set(b.eventId!, b.at);
        open = own;
      }
      ended = null;
    } else if (open && !ASKS.has(b.type)) {
      open.push(b);
      if (b.type === 'result' || b.type === 'stopped') {
        ended = { steps: open, seq: b.seq };
        open = null;
      }
    } else if (ended && b.type === 'usage' && b.seq === ended.seq) ended.steps.push(b);
    else rest.push(b);
  }
  const cards = events
    .map((event): EventsBlock => ({
      type: 'worker_events',
      // The prefix of every card in the chat: the header's requests panel jumps to it.
      key: `chat-request-${event.id}`,
      seq: -1,
      at: cardAt(event, gotAt.get(event.id)),
      cards: [{ event, steps: steps.get(event.id)! }],
    }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return grouped(mergeByTime(rest, cards));
}

/** Neighbouring cards that are not for the owner as one row, under the key of its first. */
function grouped(blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out.at(-1);
    if (b.type === 'worker_events' && last?.type === 'worker_events' && quietCards(b) && quietCards(last)) {
      out[out.length - 1] = { ...last, cards: [...last.cards, ...b.cards] };
    } else out.push(b);
  }
  return out;
}

/** `6 requests handled · 1 in work · 2 waiting`. */
export function groupLabel(cards: readonly WorkerCard[]): string {
  const count = (...states: ControllerEvent['state'][]) => cards.filter((c) => states.includes(c.event.state)).length;
  const handled = count('done', 'declined');
  const parts = [
    handled ? `${handled} ${handled === 1 ? 'request' : 'requests'} handled` : `${cards.length} requests`,
    count('in_work') ? `${count('in_work')} in work` : null,
    count('new') ? `${count('new')} waiting` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

/** The controller's work on a card, without its messages that stand in the thread already. */
export function workOf(card: WorkerCard): Block[] {
  const said = new Set(card.event.thread.map((m) => m.text.trim()));
  return card.steps.filter(
    (b) =>
      b.type !== 'session' &&
      b.type !== 'usage' &&
      !(b.type === 'message' && said.has(b.text.trim())) &&
      !(b.type === 'result' && b.ok && (!b.summary || said.has(b.summary.trim()))),
  );
}
