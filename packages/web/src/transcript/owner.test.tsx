// VM-1150: an answer to a chat request is an answer row (who, when, per-item lines), never its raw JSON.
import { chatRequestDismissedMessage, chatRequestMessage, type ActivityEvent, type ChatRequest } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from './model.js';
import { INPUTS_NEW_PAGE, INPUTS_PAGE, linkAnswers, loadInputs, ownerBlocks, turnAfter } from './owner.js';
import { TranscriptView } from './Transcript.js';

const ID = '01M9841QFTFPR8PNW6DTQHQ0VP';
const spec = {
  title: 'Inbox: 2 decisions',
  questions: [
    { id: 'heavy_suite', question: 'Heavy suite now?', options: ['Not yet', 'Now'], multi: false },
    { id: 'smoke_accounts', question: 'Smoke accounts?', options: ['Later', 'Now'], multi: false },
  ],
};
const answer = { answers: { heavy_suite: { selected: ['Not yet'] }, smoke_accounts: { selected: ['Later'] } } };
const text = chatRequestMessage({ id: ID, kind: 'questions', spec }, answer);
const event = (data: Record<string, unknown>, id = 'E1') => ({
  id,
  type: 'run.input',
  ts: '2026-12-07T11:28:35.000Z',
  actor: 'owner',
  data,
});
const render = (blocks: Block[]) => renderToString(<TranscriptView blocks={blocks} defaultExpanded={[]} />);
/** Visible text: the collapsed "Message sent to the agent" body left out. */
const visible = (html: string) => html.replace(/<pre[\s\S]*?<\/pre>/g, '');

describe('chat request answers in the transcript (VM-1150)', () => {
  it('links an input by its data and renders an answer row without visible JSON', () => {
    const [b] = ownerBlocks([event({ text, input_id: 'I1', chat_request_id: ID, chat_request_kind: 'questions' })]);
    expect(b).toMatchObject({ type: 'owner', answer: { requestId: ID, kind: 'questions', verb: 'answered' } });
    const html = render([b!]);
    expect(html).toContain(`data-chat-answer="${ID}"`);
    expect(html).not.toContain('data-owner-message');
    expect(visible(html)).not.toContain('request_id');
    expect(visible(html)).not.toContain('```json');
    expect(html).toContain('owner · answered · ');
    expect(html).toContain('Inbox: 2 decisions');
    // Without the stored request: question ids label the lines.
    expect(html).toMatch(/heavy_suite(<!-- -->)? → <\/span><span[^>]*>Not yet/);
    // The agent's text is still there, one tap away.
    expect(html).toContain('Message sent to the agent');
    expect(html).toContain('&quot;request_id&quot;');
  });

  it('falls back to the text prefix for older inputs and labels lines from the linked request', () => {
    const blocks = ownerBlocks([event({ text, input_id: 'I1' })]);
    expect(blocks[0]).toMatchObject({ answer: { requestId: ID, kind: 'questions' } });
    const request = { id: ID, kind: 'questions', spec, state: 'answered' } as unknown as ChatRequest;
    const linked = linkAnswers(blocks, [request]);
    expect(linked[0]).toMatchObject({ answer: { request } });
    const html = render(linked);
    expect(html).toMatch(/Heavy suite now\?(<!-- -->)? → <\/span><span[^>]*>Not yet/);
    expect(html).toMatch(/Smoke accounts\?(<!-- -->)? → <\/span><span[^>]*>Later/);
  });

  it('a dismissal and a system follow-up read as rows too; ordinary messages stay bubbles', () => {
    const dismissed = chatRequestDismissedMessage({ id: ID, kind: 'questions', spec }, 'not now');
    const fired =
      `[follow-up ${ID} fired] Deploy check → time reached\nDo now:\nCheck the deploy\n\n` +
      `Post the result in this chat and on the follow-up's card: vibem chat follow-up result ${ID} "<one line>"`;
    const blocks = ownerBlocks([
      event({ text: dismissed }, 'E1'),
      { ...event({ text: fired }, 'E2'), actor: 'system' },
      event({ text: 'plain hello' }, 'E3'),
    ]);
    expect(blocks.map((b) => (b.type === 'owner' ? (b.answer?.verb ?? null) : null))).toEqual([
      'dismissed',
      'fired',
      null,
    ]);
    const html = render(blocks);
    expect(html).toContain('owner · dismissed · ');
    expect(html).toContain('the owner dismissed it: not now');
    expect(html).toContain('system · follow-up fired · ');
    expect(html).toContain('time reached');
    expect(html).toContain('data-owner-message');
  });
});

describe('turnAfter (VM-2234)', () => {
  it('transcript entries say when a turn of this run starts and ends; everything else says nothing', () => {
    const ev = (kinds: string[], run_id = 'R1', type = 'run.event') => ({
      type,
      data: { run_id, entries: kinds.map((kind, seq) => ({ seq, events: [{ kind }] })) },
    });
    expect(turnAfter(ev(['usage_live', 'text']), 'R1')).toBe(true);
    expect(turnAfter(ev(['tool', 'result', 'usage']), 'R1')).toBe(false);
    expect(turnAfter(ev(['result', 'text']), 'R1')).toBe(true);
    expect(turnAfter(ev(['usage']), 'R1')).toBeNull();
    expect(turnAfter(ev(['text'], 'R2'), 'R1')).toBeNull();
    expect(turnAfter(ev(['text'], 'R1', 'run.log'), 'R1')).toBeNull();
    expect(turnAfter({ type: 'run.event' }, 'R1')).toBeNull();
  });
});

describe('loadInputs (VM-2695)', () => {
  /** A log of `n` messages behind a cursor-paged endpoint, newest first. */
  const server = (n: number) => {
    const log = Array.from({ length: n }, (_, i) => event({ text: `m${i}` }, `E${i}`) as unknown as ActivityEvent);
    const asked: { limit: number; cursor?: string }[] = [];
    return {
      log,
      asked,
      fetch: async (q: { limit: number; cursor?: string }) => {
        asked.push(q);
        const end = q.cursor ? Number(q.cursor) : log.length;
        const start = Math.max(0, end - q.limit);
        return { items: log.slice(start, end).reverse(), next_cursor: start > 0 ? String(start) : null };
      },
    };
  };

  it('reads every page of a long session, so its first message stays', async () => {
    const s = server(2 * INPUTS_PAGE + 30);
    const all = await loadInputs(s.fetch);
    expect(all.map((e) => e.id)).toEqual(s.log.map((e) => e.id).reverse());
    expect(s.asked).toHaveLength(3);
    expect(ownerBlocks(all)).toHaveLength(s.log.length);
  });

  it('with an earlier read it fetches only what is new, also when that is more than a page', async () => {
    const s = server(700);
    const known = await loadInputs(s.fetch);
    s.asked.length = 0;
    s.log.push(event({ text: 'new' }, 'N1') as unknown as ActivityEvent);
    const one = await loadInputs(s.fetch, known);
    expect(s.asked).toEqual([{ limit: INPUTS_NEW_PAGE }]);
    expect(one.map((e) => e.id)).toEqual(['N1', ...known.map((e) => e.id)]);
    for (let i = 0; i < 80; i++) s.log.push(event({ text: 'x' }, `X${i}`) as unknown as ActivityEvent);
    const more = await loadInputs(s.fetch, one);
    expect(more.map((e) => e.id)).toEqual(s.log.map((e) => e.id).reverse());
  });
});
