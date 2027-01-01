/**
 * The owner's messages of a session in its transcript (tasks 537, 552): `run.input` activity events become `owner`
 * blocks, merged by time with the provider's blocks. Used by the controller/chat view and the Run page (Transcript and
 * Live tabs, e.g. after a takeover).
 */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import {
  CHAT_REQUEST_KINDS,
  editedMessageOf,
  parseChatRequestMessage,
  type ActivityEvent,
  type ChatRequest,
  type ChatRequestKind,
  type RunInputList,
  type RunInputRecord,
} from '@vibem/shared';
import { api } from '../lib/api.js';
import { useEventListener, type LiveEvent } from '../lib/events.js';
import { runActivityKey } from '../ui/activity.js';
import { attachmentsOf, type Block, type OwnerAnswer, type OwnerPart } from './model.js';

export const inputsKey = (runId: string) => ['runs', runId, 'inputs'] as const;

/** What the `run.input.*` follow-up events say about each message (by `input_id`), for when the master's in-memory
 * delivery records are gone (a restart): the latest edit, delivery (with its group) and cancellation. */
interface InputFacts {
  text?: string;
  textAt?: string;
  deliveredAt?: string;
  group?: string;
  cancelled?: boolean;
  /** Why the session never got it (`run.input.dropped`, not by its sender). */
  dropped?: string;
  /** It was held when it was sent, or waited again after a wake-up that failed. */
  held?: boolean;
  /** Replaced by this edited message (task VM-1415). */
  supersededBy?: string;
}

function factsOf(
  events: readonly { type?: string; ts: string; data: Readonly<Record<string, unknown>> }[],
): Map<string, InputFacts> {
  const out = new Map<string, InputFacts>();
  for (const e of events) {
    const id = typeof e.data.input_id === 'string' ? e.data.input_id : null;
    if (!id || e.type === undefined) continue;
    const f = out.get(id) ?? {};
    if (e.type === 'run.input') {
      if (typeof e.data.group === 'string') f.group = e.data.group;
      if (e.data.state === 'queued') f.held = true;
    } else if (e.type === 'run.input.requeued') f.held = true;
    else if (e.type === 'run.input.updated' && typeof e.data.text === 'string') {
      // The list comes newest first: the latest edit wins whatever the order.
      if (!f.textAt || e.ts > f.textAt) {
        f.text = e.data.text;
        f.textAt = e.ts;
      }
    } else if (e.type === 'run.input.delivered') {
      if (typeof e.data.delivered_at === 'string') f.deliveredAt = e.data.delivered_at;
      if (typeof e.data.group === 'string') f.group = e.data.group;
    } else if (e.type === 'run.input.dropped') {
      if (e.data.reason === 'cancelled') f.cancelled = true;
      else f.dropped = typeof e.data.reason === 'string' ? e.data.reason : 'session ended';
    } else if (e.type === 'run.input.superseded' && typeof e.data.by === 'string') f.supersededBy = e.data.by;
    out.set(id, f);
  }
  return out;
}

/**
 * The owner's messages of a session (`run.input` activity) as transcript blocks, oldest first. With the delivery
 * records (task VM-173): a message still queued is left out (the Queued block shows it), a delivered one sits where the
 * agent got it (delivery time) with its final text, a dropped one keeps its place and is marked.
 * Only `run.input` itself is a message: the activity filter `type=run.input` is a type prefix, so the list also holds
 * `run.input.delivered` / `.dropped` / `.updated` (same `input_id`), which made a queued message show twice once it was
 * delivered (task VM-299); they fill in for the records when those are gone.
 * Task VM-1416: a message its sender cancelled while queued is gone from the chat, and queued messages the session got
 * together as one input are one bubble of several parts.
 * `ended` (VM-2631): the session is over and has no queue any more, so a message that waited and has no delivery is
 * marked as not delivered, also when a record read before the end still calls it queued.
 */
export function ownerBlocks(
  events: readonly (Pick<ActivityEvent, 'id' | 'ts' | 'actor' | 'data'> & { type?: string })[],
  delivery?: readonly RunInputRecord[],
  ended = false,
): Block[] {
  const byId = new Map((delivery ?? []).map((r) => [r.id, r]));
  const facts = factsOf(events);
  const out: OwnerBlock[] = [];
  const groups = new Map<string, OwnerBlock[]>();
  for (const e of events) {
    if (e.type !== undefined && e.type !== 'run.input') continue;
    const id = typeof e.data.input_id === 'string' ? e.data.input_id : null;
    const record = id ? byId.get(id) : undefined;
    const r = ended && record?.state === 'queued' ? undefined : record;
    const f = (id ? facts.get(id) : undefined) ?? {};
    if (r?.state === 'queued') continue;
    if (r ? r.state === 'dropped' && r.drop_reason === 'cancelled' : f.cancelled) continue;
    // An edited message (task VM-1415) carries a line for the session in front of its text: shown as "edited".
    const sent = editedMessageOf(r ? r.text : (f.text ?? (typeof e.data.text === 'string' ? e.data.text : '')));
    const text = sent.text;
    const answer = answerOf(text, e.data);
    const dropped = r
      ? r.state === 'dropped'
        ? (r.drop_reason ?? 'not delivered')
        : undefined
      : (f.dropped ?? (ended && f.held && !f.deliveredAt ? 'session ended' : undefined));
    const deliveredAt = r ? (r.state === 'delivered' ? r.delivered_at : null) : (f.deliveredAt ?? null);
    const block: OwnerBlock = {
      type: 'owner' as const,
      key: `input-${e.id}`,
      seq: 0,
      at: deliveredAt ?? e.ts,
      action: 'message',
      text,
      by: e.actor,
      ...(id ? { inputId: id } : {}),
      ...(sent.edited ? { edited: true } : {}),
      ...(f.supersededBy ? { supersededBy: f.supersededBy } : {}),
      ...(typeof e.data.resumed_from === 'string' ? { resumedFrom: e.data.resumed_from } : {}),
      ...(typeof e.data.controller_event_id === 'string' ? { eventId: e.data.controller_event_id } : {}),
      ...(answer ? { answer } : {}),
      ...(dropped ? { dropped } : {}),
      ...(Array.isArray(e.data.attachments) ? { attachments: attachmentsOf(e.data.attachments) } : {}),
    };
    const group = r?.group ?? f.group;
    if (group && !answer && block.by !== 'system') {
      const list = groups.get(group);
      if (list) {
        list.push(block);
        continue;
      }
      groups.set(group, [block]);
    }
    out.push(block);
  }
  const heads = new Map([...groups.values()].map((g) => [g[0]!, g]));
  return out
    .map((b) => {
      const group = heads.get(b);
      return group && group.length > 1 ? grouped(group) : b;
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

type OwnerBlock = Extract<Block, { type: 'owner' }>;

/** One bubble for messages delivered together (task VM-1416): in the order they were sent, at the delivery time. */
function grouped(list: readonly OwnerBlock[]): OwnerBlock {
  const first = list[0]!;
  const parts: OwnerPart[] = list.map((b) => ({
    key: b.key,
    text: b.text,
    by: b.by,
    ...(b.attachments?.length ? { attachments: b.attachments } : {}),
  }));
  const attachments = list.flatMap((b) => b.attachments ?? []);
  return {
    ...first,
    at: list.reduce((at, b) => (b.at > at ? b.at : at), first.at),
    text: list.map((b) => b.text).join('\n\n'),
    ...(attachments.length ? { attachments } : {}),
    parts,
  };
}

/**
 * The chat request a message answers (VM-1150): `data.chat_request_id` / `chat_request_kind` of its input, else (older
 * messages) the `[chat request <id> answered] …` prefix of its text; null for an ordinary message. The text gives what
 * happened and the answer; a linked message whose text does not read back stays an ordinary one.
 */
export function answerOf(text: string, data: Readonly<Record<string, unknown>>): OwnerAnswer | null {
  const parsed = parseChatRequestMessage(text);
  if (!parsed) return null;
  const id = typeof data.chat_request_id === 'string' ? data.chat_request_id : parsed.request_id;
  const linkedKind =
    typeof data.chat_request_kind === 'string' &&
    (CHAT_REQUEST_KINDS as readonly string[]).includes(data.chat_request_kind)
      ? (data.chat_request_kind as ChatRequestKind)
      : null;
  return {
    requestId: id,
    kind: linkedKind ?? parsed.kind,
    verb: parsed.verb,
    title: parsed.title,
    summary: parsed.summary,
    answer: parsed.answer,
  };
}

/** Owner blocks that answer one of `requests` get it (its spec labels the answer's items, VM-1150). */
export function linkAnswers(blocks: readonly Block[], requests: readonly ChatRequest[]): Block[] {
  if (requests.length === 0) return [...blocks];
  const byId = new Map(requests.map((r) => [r.id, r]));
  return blocks.map((b) => {
    if (b.type !== 'owner' || !b.answer) return b;
    const request = byId.get(b.answer.requestId);
    return request ? { ...b, answer: { ...b.answer, request, kind: b.answer.kind ?? request.kind } } : b;
  });
}

/** `run.turn_stopped` events of a session (task VM-1415); under {@link inputsKey}, so run events refresh it. */
export const stopsKey = (runId: string) => ['runs', runId, 'inputs', 'stops'] as const;

/** The owner stopped a reply (`run.turn_stopped`, task VM-1415): a divider where it happened. */
export function stoppedBlocks(events: readonly Pick<ActivityEvent, 'id' | 'ts' | 'actor' | 'data'>[]): Block[] {
  return events
    .map((e) => ({
      type: 'stopped' as const,
      key: `stopped-${e.id}`,
      seq: 0,
      at: typeof e.data.stopped_at === 'string' ? e.data.stopped_at : e.ts,
      by: e.actor,
    }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The message the owner may edit after sending it (task VM-1415): their last delivered message while nothing is
 * queued after it (queued ones are edited in the queue). Null when there is none.
 */
export function editableInput(items: readonly RunInputRecord[] | undefined, actor = 'owner'): RunInputRecord | null {
  if (!items?.length || items.some((r) => r.state === 'queued')) return null;
  const last = items.filter((r) => r.state === 'delivered').at(-1);
  if (!last || last.actor !== actor || parseChatRequestMessage(last.text)) return null;
  return last;
}

export const deliveryKey = (runId: string) => ['runs', runId, 'delivery'] as const;

/** Transcript events that mean a turn is running; `result` ends it (the master's `RunService.onRunEvents`). */
const TURN_EVENTS: ReadonlySet<string> = new Set(['text', 'tool', 'compacting']);

/** Whether a turn of run `runId` runs after this event; null when the event does not say (VM-2234). */
export function turnAfter(event: LiveEvent, runId: string): boolean | null {
  if (event.type !== 'run.event') return null;
  const data = event.data as { run_id?: string; entries?: { events?: { kind: string }[] }[] } | undefined;
  if (data?.run_id !== runId || !Array.isArray(data.entries)) return null;
  const last = data.entries
    .flatMap((e) => e.events ?? [])
    .findLast((ev) => ev.kind === 'result' || TURN_EVENTS.has(ev.kind));
  return last ? last.kind !== 'result' : null;
}

/**
 * Delivery state of a session's messages (`GET /runs/:id/inputs`, task VM-172/173): refreshed by every `run.input*`
 * event, when a turn starts or ends (`busy`: the Stop button; not on every transcript entry, VM-2234), and every few
 * seconds while some are queued.
 */
export function useRunDelivery(runId: string, enabled = true) {
  const qc = useQueryClient();
  const turn = useRef<{ runId: string; running: boolean } | null>(null);
  useEventListener((e) => {
    const running = turnAfter(e, runId);
    if (running !== null) {
      if (turn.current?.runId === runId && turn.current.running === running) return;
      turn.current = { runId, running };
      void qc.invalidateQueries({ queryKey: deliveryKey(runId) });
      // Waiting, wake-ups and background tasks change with the turn too.
      void qc.invalidateQueries({ queryKey: runActivityKey(runId) });
      return;
    }
    if (e.type.startsWith('run.input')) void qc.invalidateQueries({ queryKey: deliveryKey(runId) });
  });
  return useQuery({
    queryKey: deliveryKey(runId),
    queryFn: () => api.ops.getRunInputs({ params: { id: runId } }) as Promise<RunInputList>,
    enabled,
    refetchInterval: (q) => (q.state.data?.items.some((i) => i.state === 'queued') ? 4000 : false),
  });
}

/** Transcript blocks with the owner's messages placed before the first block that came after them. */
export function mergeByTime(blocks: readonly Block[], owner: readonly Block[]): Block[] {
  if (owner.length === 0) return [...blocks];
  const out: Block[] = [];
  let i = 0;
  for (const b of blocks) {
    while (i < owner.length && owner[i]!.at <= b.at) out.push(owner[i++]!);
    out.push(b);
  }
  while (i < owner.length) out.push(owner[i++]!);
  return out;
}

/** One page of a session's `run.input*` events, newest first (injected in tests). */
export type FetchInputs = (q: {
  limit: number;
  cursor?: string;
}) => Promise<{ items: ActivityEvent[]; next_cursor: string | null }>;

/** Page sizes of {@link loadInputs}: a whole session, and what is new since the last read. */
export const INPUTS_PAGE = 500;
export const INPUTS_NEW_PAGE = 50;

/**
 * Every `run.input*` event of a session, newest first, page by page (VM-2695: the newest 200 alone dropped the owner's
 * first messages of a long chat while the answers stayed). The log only grows, so with an earlier complete read
 * (`known`) it stops at the first event of that one: a new message costs one small page, not the whole session.
 */
export async function loadInputs(fetch: FetchInputs, known: readonly ActivityEvent[] = []): Promise<ActivityEvent[]> {
  const seen = new Set(known.map((e) => e.id));
  const out: ActivityEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetch({
      limit: known.length && !cursor ? INPUTS_NEW_PAGE : INPUTS_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    const at = page.items.findIndex((e) => seen.has(e.id));
    if (at >= 0) return [...out, ...page.items.slice(0, at), ...known];
    out.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

/** The query of a session's messages, shared by the chats and the Run page. */
export function ownerInputsQuery(qc: QueryClient, runId: string) {
  return {
    queryKey: inputsKey(runId),
    queryFn: () =>
      loadInputs(
        (q) => api.ops.listActivity({ query: { run: runId, type: 'run.input', ...q } }) as ReturnType<FetchInputs>,
        qc.getQueryData<ActivityEvent[]>(inputsKey(runId)),
      ),
  };
}

/** `run.input` events of a run, refreshed when a new one arrives on the event stream. */
export function useOwnerInputs(runId: string) {
  const qc = useQueryClient();
  useEventListener((e) => {
    // The live event carries no run id at the top level: any owner message refreshes the list, and so does what
    // became of it (dropped with its session, VM-2631).
    if (e.type.startsWith('run.input')) void qc.invalidateQueries({ queryKey: inputsKey(runId) });
  });
  return useQuery(ownerInputsQuery(qc, runId));
}
