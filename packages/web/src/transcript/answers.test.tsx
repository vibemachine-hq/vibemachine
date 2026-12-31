// VM-3158: an answer shows on its request's card (choice, delivery, result), never as a message; the card stands where
// the work it caused begins.
import { chatRequestMessage, type ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { placeAnswers, requestCardAt, requestsShownIn } from './answers.js';
import { chatRequestBlocks } from './ChatRequestCard.js';
import type { Block } from './model.js';
import { linkAnswers, mergeByTime, ownerBlocks } from './owner.js';
import { TranscriptView } from './Transcript.js';

const RUN = '01M96Z0000000000000000000R';
const ts = (min: number) => `2026-12-31T12:${String(min).padStart(2, '0')}:00.000Z`;
const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: RUN,
  kind: 'text',
  spec: { title: 'Which region?' },
  state: 'answered',
  answer: { text: 'eu-west' },
  summary: 'eu-west',
  resolved_by: 'owner',
  delivered_to: RUN,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: ts(1),
  resolved_at: ts(20),
  expires_at: '2027-01-07T12:00:00.000Z',
  delivery: 'read',
  delivered_at: ts(20),
  read_at: ts(21),
  ...over,
});
const said = (min: number, text = `said ${min}`): Block =>
  ({ type: 'message', key: `m${min}`, seq: min, at: ts(min), text }) as Block;
const ended = (min: number): Block => ({
  type: 'result',
  key: `r${min}`,
  seq: min,
  at: ts(min),
  ok: true,
  summary: null,
});
const input = (min: number, text: string, data: Record<string, unknown> = {}) => ({
  id: `E${min}`,
  type: 'run.input',
  ts: ts(min),
  actor: 'owner',
  data: { text, input_id: `I${min}`, ...data },
});
const answered = (min: number, r: ChatRequest) =>
  input(min, chatRequestMessage(r, r.answer), { chat_request_id: r.id, chat_request_kind: r.kind });

function chat(transcript: Block[], inputs: ReturnType<typeof input>[], requests: ChatRequest[]): Block[] {
  const owner = [
    ...linkAnswers(ownerBlocks(inputs), requests),
    ...chatRequestBlocks(requestsShownIn(requests, RUN), (r) => requestCardAt(r, RUN)),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return placeAnswers(mergeByTime(transcript, owner), RUN);
}
const order = (blocks: Block[]) => blocks.map((b) => (b.type === 'message' ? b.text : b.type));
const html = (blocks: Block[]) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <TranscriptView blocks={blocks} />
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');

describe('answers in the chat (VM-3158)', () => {
  it('an answer that starts a turn after other talk: the card stands there, a marker where it was asked', () => {
    const r = req();
    const blocks = chat(
      [said(2), ended(3), said(11), ended(12), said(21, 'work')],
      [input(10, 'something else'), answered(20, r)],
      [r],
    );
    expect(order(blocks)).toEqual([
      'chat_asked',
      'said 2',
      'result',
      'owner',
      'said 11',
      'result',
      'chat_request',
      'work',
    ]);
    const page = html(blocks);
    expect(page).toContain('Asked: Which region?');
    expect(page).toContain('answered below');
    expect(page).not.toContain('data-chat-answer');
    expect(page).not.toContain('request_id');
  });

  it('answered right after the question, the card stays where it is', () => {
    const r = req();
    const blocks = chat([said(2), ended(3), said(21, 'work')], [answered(20, r)], [r]);
    expect(order(blocks)).toEqual(['chat_request', 'said 2', 'result', 'work']);
  });

  it('an answer into a running turn leaves its card in place, also when the owner started that turn', () => {
    const r = req();
    const running = [said(2), ended(3), said(11), said(21)];
    expect(order(chat(running, [input(10, 'else'), answered(20, r)], [r]))).toEqual([
      'chat_request',
      'said 2',
      'result',
      'owner',
      'said 11',
      'said 21',
    ]);
    expect(order(chat([said(2), ended(3), said(21)], [input(19, 'else'), answered(20, r)], [r]))).toEqual([
      'chat_request',
      'said 2',
      'result',
      'owner',
      'said 21',
    ]);
  });

  it("an earlier session's request has its card here at the answer; one answered elsewhere has none", () => {
    const old = req({ run_id: '01M96Z0000000000000000000Q' });
    expect(order(chat([said(21)], [answered(20, old)], [old]))).toEqual(['chat_request', 'said 21']);
    // Read by the session itself: no message carried it.
    const fetched = req({ run_id: old.run_id, delivered_at: null });
    expect(order(chat([said(19), said(22)], [], [fetched]))).toEqual(['said 19', 'chat_request', 'said 22']);
    const other = req({ run_id: old.run_id, delivered_to: old.run_id });
    expect(order(chat([said(21)], [answered(20, other)], [other]))).toEqual(['owner', 'said 21']);
  });

  it('a follow-up that fired stays a message of its own', () => {
    const r = req({
      kind: 'progress',
      spec: { title: 'Build', ref: { type: 'job', id: 'J1' } },
      answer: { state: 'done' },
    });
    expect(order(chat([said(21)], [answered(20, r)], [r]))).toEqual(['chat_request', 'owner', 'said 21']);
  });
});

describe('the answered card (VM-3158)', () => {
  const card = (over: Partial<ChatRequest>) => html(chatRequestBlocks([req(over)]));
  const text = (over: Partial<ChatRequest>) => card(over).replace(/<[^>]+>/g, '');

  it('says where the answer is', () => {
    expect(card({ delivery: 'waiting', delivered_at: null, read_at: null })).toContain('data-delivery="waiting"');
    expect(text({ delivery: 'waiting', delivered_at: null, read_at: null })).toContain(
      'waiting — the controller gets it',
    );
    expect(text({ delivery: 'delivered', read_at: null })).toMatch(/delivered \d\d:20:00$/m);
    expect(text({})).toMatch(/delivered \d\d:20:00 · read by the controller \d\d:21:00/);
    expect(text({ delivered_at: null })).not.toContain('delivered');
    // Answered before deliveries were recorded, or nothing to deliver.
    expect(card({ delivery: null })).not.toContain('answer-delivery');
  });

  it('shows what the session reported', () => {
    const results = [{ item: 'result', status: 'failed', note: 'the region is full' }];
    expect(text({ answer: { text: 'eu-west', results } })).toContain('failed: the region is full');
    expect(card({})).not.toContain('answer-result');
  });
});
