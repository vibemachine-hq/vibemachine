/**
 * The owner's answers in a chat (task VM-3158, SPEC §10 "Chat requests"): an answer shows on the card of its request
 * (the choice, its delivery, the result), never as a message of its own. Where the answer started a turn much later
 * than the question, the card stands at the answer, so the work it caused follows under it, and a one-line marker stays
 * where it was asked.
 */
import type { ChatRequest } from '@vibem/shared';
import type { Block } from './model.js';

type RequestBlock = Extract<Block, { type: 'chat_request' }>;

/** A message of these is an event of its own (a run finished, a follow-up fired), not an answer to a waiting card. */
const NOT_ANSWERS: ReadonlySet<ChatRequest['kind']> = new Set(['progress', 'follow_up']);

/** The requests a session's transcript has cards of: its own, and earlier sessions' whose answer went into it. */
export function requestsShownIn(requests: readonly ChatRequest[], runId: string): ChatRequest[] {
  return requests.filter(
    (r) => r.run_id === runId || (r.delivered_to === runId && !!r.delivery && !NOT_ANSWERS.has(r.kind)),
  );
}

/** Where a request's card stands before {@link placeAnswers}: when it was asked, another session's when it was answered. */
export function requestCardAt(r: ChatRequest, runId: string): string {
  return r.run_id === runId ? r.created_at : (r.delivered_at ?? r.read_at ?? r.resolved_at ?? r.created_at);
}

/** Whether the message at `index` started a turn: nothing of a running turn stands before it. */
function startsTurn(blocks: readonly Block[], index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const b = blocks[i]!;
    switch (b.type) {
      case 'result':
      case 'limit':
      case 'error':
      case 'stopped':
        return true;
      case 'owner':
        if (!b.dropped) return false;
        break;
      case 'message':
      case 'tool':
      case 'todos':
      case 'compacting':
        return false;
    }
  }
  return true;
}

/** Whether the conversation went on between a card and its answer: a message of the owner, or more than a closing line. */
function wentOn(between: readonly Block[]): boolean {
  const count = (type: Block['type']) => between.filter((b) => b.type === type).length;
  return between.some((b) => b.type === 'owner' && !b.answer) || count('message') > 1 || count('result') > 1;
}

/** Drops the messages that carried an answer whose card is among `blocks` (by time), and moves cards to their answer. */
export function placeAnswers(blocks: readonly Block[], runId: string): Block[] {
  const cards = new Map<string, number>();
  blocks.forEach((b, i) => {
    if (b.type === 'chat_request' && !NOT_ANSWERS.has(b.request.kind)) cards.set(b.request.id, i);
  });
  if (cards.size === 0) return [...blocks];
  const gone = new Set<number>();
  /** The last message of each answer: one sent again after a limit counts from there. */
  const answers = new Map<string, number>();
  blocks.forEach((b, i) => {
    if (b.type !== 'owner' || !b.answer) return;
    const card = cards.get(b.answer.requestId);
    if (card === undefined) return;
    const { request } = blocks[card] as RequestBlock;
    // The owner took the request back to answer it again, or (before VM-3158) the answer never arrived: that stays said.
    if (request.state === 'pending' || (b.dropped && !request.delivery)) return;
    gone.add(i);
    if (!b.dropped) answers.set(request.id, i);
  });
  const put = new Map<number, Block>();
  for (const [id, i] of answers) {
    const from = cards.get(id)!;
    const card = blocks[from] as RequestBlock;
    const own = card.request.run_id === runId;
    if (own && !(from < i && startsTurn(blocks, i) && wentOn(blocks.slice(from + 1, i)))) continue;
    put.set(i, { ...card, at: blocks[i]!.at });
    if (own)
      put.set(from, { type: 'chat_asked', key: `chat-asked-${id}`, seq: -1, at: card.at, request: card.request });
    else gone.add(from);
  }
  return blocks.flatMap((b, i) => put.get(i) ?? (gone.has(i) ? [] : [b]));
}
