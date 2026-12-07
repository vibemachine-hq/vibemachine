/**
 * The owner's messages of a session in its transcript (tasks 537, 552): `run.input` activity events become `owner`
 * blocks, merged by time with the provider's blocks. Used by the controller/chat view and the Run page (Transcript and
 * Live tabs, e.g. after a takeover).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CHAT_REQUEST_KINDS,
  parseChatRequestMessage,
  type ActivityEvent,
  type ChatRequest,
  type ChatRequestKind,
  type RunInputList,
  type RunInputRecord,
} from '@vibem/shared';
import { api } from '../lib/api.js';
import { useEventListener } from '../lib/events.js';
import { attachmentsOf, type Block, type OwnerAnswer } from './model.js';

export const inputsKey = (runId: string) => ['runs', runId, 'inputs'] as const;

/**
 * The owner's messages of a session (`run.input` activity) as transcript blocks, oldest first. With the delivery
 * records (task VM-173): a message still queued is left out (the Queued block shows it), a delivered one sits where the
 * agent got it (delivery time) with its final text, a dropped one keeps its place and is marked.
 * Only `run.input` itself is a message: the activity filter `type=run.input` is a type prefix, so the list also holds
 * `run.input.delivered` / `.dropped` / `.updated` (same `input_id`), which made a queued message show twice once it was
 * delivered (task VM-299).
 */
export function ownerBlocks(
  events: readonly (Pick<ActivityEvent, 'id' | 'ts' | 'actor' | 'data'> & { type?: string })[],
  delivery?: readonly RunInputRecord[],
): Block[] {
  const byId = new Map((delivery ?? []).map((r) => [r.id, r]));
  const out: Block[] = [];
  for (const e of events) {
    if (e.type !== undefined && e.type !== 'run.input') continue;
    const id = typeof e.data.input_id === 'string' ? e.data.input_id : null;
    const r = id ? byId.get(id) : undefined;
    if (r?.state === 'queued') continue;
    const text = r ? r.text : typeof e.data.text === 'string' ? e.data.text : '';
    const answer = answerOf(text, e.data);
    out.push({
      type: 'owner' as const,
      key: `input-${e.id}`,
      seq: 0,
      at: r?.state === 'delivered' && r.delivered_at ? r.delivered_at : e.ts,
      action: 'message',
      text,
      by: e.actor,
      ...(answer ? { answer } : {}),
      ...(r?.state === 'dropped' ? { dropped: r.drop_reason ?? 'not delivered' } : {}),
      ...(Array.isArray(e.data.attachments) ? { attachments: attachmentsOf(e.data.attachments) } : {}),
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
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

export const deliveryKey = (runId: string) => ['runs', runId, 'delivery'] as const;

/**
 * Delivery state of a session's messages (`GET /runs/:id/inputs`, task VM-172/173): refreshed by every `run.input*`
 * event, and every few seconds while some are queued.
 */
export function useRunDelivery(runId: string, enabled = true) {
  const qc = useQueryClient();
  useEventListener((e) => {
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

/** `run.input` events of a run, refreshed when a new one arrives on the event stream. */
export function useOwnerInputs(runId: string) {
  const qc = useQueryClient();
  useEventListener((e) => {
    // The live event carries no run id at the top level: any owner message refreshes the (small) list.
    if (e.type === 'run.input') void qc.invalidateQueries({ queryKey: inputsKey(runId) });
  });
  return useQuery({
    queryKey: inputsKey(runId),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: runId, type: 'run.input', limit: 200 } })).items as ActivityEvent[],
  });
}
