// VM-3159: a request from a run is a card with the controller's work and reply in it, not messages in the conversation.
import type { ControllerEvent, InboxItem } from '@vibem/shared';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderInMode } from '../ui/renderModes.js';
import { statsOf, withSuperseded, type Block } from './model.js';
import { mergeByTime, ownerBlocks } from './owner.js';
import { requestsPanel } from './RequestsButton.js';
import { TranscriptView } from './Transcript.js';
import { groupLabel, placeWorkerEvents, quietCards, workOf } from './workerEvents.js';
import { WorkerEvents } from './WorkerEventCard.js';

const ts = (min: number, sec = 0) =>
  `2026-12-31T12:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000Z`;
const event = (n: number, over: Partial<ControllerEvent> = {}): ControllerEvent => ({
  id: `EV${n}`,
  project_id: 'P',
  kind: 'run_request',
  source: `dev run ${n}`,
  source_run_id: null,
  title: `Request ${n}`,
  text: `Please do ${n}`,
  urgent: false,
  state: 'done',
  note: null,
  tell_owner: false,
  inbox_item_id: null,
  diagnosis_id: null,
  thread: [{ by: 'controller:P', text: `reply ${n}`, at: ts(n, 3) }],
  run_ids: ['R'],
  created_at: ts(0),
  started_at: ts(n),
  settled_at: ts(n, 4),
  needs_owner_at: null,
  ...over,
});
const input = (min: number, text: string, data: Record<string, unknown> = {}, actor = 'owner') => ({
  id: `E${min}`,
  type: 'run.input',
  ts: ts(min),
  actor,
  data: { text, input_id: `I${min}`, ...data },
});
const brought = (n: number, min = n) =>
  input(min, `[Request from a run] ${n}`, { controller_event_id: `EV${n}` }, 'system');
const said = (min: number, sec: number, text: string): Block => ({
  type: 'message',
  key: `m${min}-${sec}`,
  seq: min * 100 + sec,
  at: ts(min, sec),
  text,
});
const tool = (min: number, sec: number): Block => ({
  type: 'tool',
  key: `t${min}-${sec}`,
  seq: min * 100 + sec,
  at: ts(min, sec),
  name: 'Bash',
  label: 'Bash',
  args: 'vibem task show',
  input: {},
  vibem: false,
  result: { ok: true, text: '', images: [] },
});
const ended = (min: number, sec: number): Block => ({
  type: 'result',
  key: `r${min}-${sec}`,
  seq: min * 100 + sec,
  at: ts(min, sec),
  ok: true,
  summary: null,
});
const turn = (min: number, reply = `reply ${min}`) => [tool(min, 2), said(min, 3, reply), ended(min, 4)];
const place = (transcript: Block[], inputs: ReturnType<typeof input>[], events: ControllerEvent[]) =>
  placeWorkerEvents(mergeByTime(transcript, ownerBlocks(inputs)), events);
const kinds = (blocks: readonly Block[]) =>
  blocks.map((b) =>
    b.type === 'worker_events' ? b.cards.map((c) => c.event.id).join('+') : 'text' in b ? b.text : b.type,
  );
const text = (html: string) =>
  html
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

describe('requests from runs in the chat (VM-3159)', () => {
  it('ten handled requests are one row: no message in the conversation', () => {
    const ns = Array.from({ length: 10 }, (_, i) => i + 2);
    const blocks = place(
      [said(1, 3, 'hello'), ended(1, 4), ...ns.flatMap((n) => turn(n))],
      [input(1, 'hi'), ...ns.map((n) => brought(n))],
      ns.map((n) => event(n)),
    );
    expect(kinds(blocks)).toEqual(['hi', 'hello', 'result', ns.map((n) => `EV${n}`).join('+')]);
    expect(blocks.filter((b) => !quietCards(b))).toHaveLength(3);
    // Their work still counts in the session's stats.
    expect(statsOf(blocks)).toMatchObject({ messages: 11, tools: 10 });
    const html = text(renderInMode(<TranscriptView blocks={blocks} />, 'simple'));
    expect(html).toContain('10 requests handled');
    expect(html).not.toContain('reply 5');
  });

  it('what the owner wrote during a turn on a request is answered in the conversation', () => {
    const blocks = place(
      [tool(2, 2), said(2, 40, 'answer to you'), ended(2, 50)],
      [brought(2), { ...input(2, 'and the release?'), id: 'E2b', ts: ts(2, 30) }],
      [event(2)],
    );
    expect(kinds(blocks)).toEqual(['EV2', 'and the release?', 'answer to you', 'result']);
    expect(blocks[0]).toMatchObject({ cards: [{ steps: [{ type: 'tool' }] }] });
  });

  it('a second turn after a message in the thread goes into the same card', () => {
    const blocks = place([...turn(2), ...turn(5, 'again')], [brought(2), brought(2, 5)], [event(2)]);
    expect(kinds(blocks)).toEqual(['EV2']);
    const [b] = blocks as [Extract<Block, { type: 'worker_events' }>];
    // The reply stands in the thread; only what is not there is left as work.
    expect(workOf(b.cards[0]).map((x) => x.type)).toEqual(['tool', 'tool', 'message']);
  });

  it('a question to the owner that came up in the turn stays in the conversation', () => {
    const ask = { type: 'chat_request', key: 'q', seq: -1, at: ts(2, 2), request: {} } as unknown as Block;
    const merged = mergeByTime([tool(2, 1), ask, said(2, 3, 'reply 2'), ended(2, 4)], ownerBlocks([brought(2)]));
    expect(kinds(placeWorkerEvents(merged, [event(2)]))).toEqual(['EV2', 'chat_request']);
  });

  it('one that needs the owner, or tells them something, stands on its own where that happened', () => {
    const blocks = place(
      [...turn(2), ...turn(3), ...turn(4), said(6, 3, 'later'), ended(6, 4)],
      [brought(2), brought(3), brought(4), input(6, 'next')],
      [
        event(2),
        event(3, { state: 'needs_you', note: 'Pay **20 €**?', needs_owner_at: ts(8) }),
        event(4, { tell_owner: true, note: 'The import is live.', settled_at: ts(5) }),
      ],
    );
    expect(kinds(blocks)).toEqual(['EV2', 'EV4', 'next', 'later', 'result', 'EV3']);
    expect(blocks.map(quietCards)).toEqual([true, false, false, false, false, false]);
    expect(
      requestsPanel(
        [],
        Date.now(),
        [],
        blocks.flatMap((b) => (b.type === 'worker_events' ? b.cards.map((c) => c.event) : [])),
      ),
    ).toMatchObject({ count: 1 });
  });

  it('a request without a card in the list stays a message, and an edited answer does not swallow cards', () => {
    expect(kinds(place(turn(2), [brought(2)], [event(9)]))).toContain('[Request from a run] 2');
    const inputs = [input(1, 'first'), { ...input(4, 'edited'), data: { text: 'edited', input_id: 'I4' } }];
    const blocks = place([...turn(1), ...turn(2)], [inputs[0]!, brought(2), inputs[1]!], [event(2)]).map((b) =>
      b.type === 'owner' && b.inputId === 'I1' ? { ...b, supersededBy: 'I4' } : b,
    );
    expect(withSuperseded(blocks).map((b) => b.type)).toEqual(['owner', 'superseded', 'worker_events', 'owner']);
  });

  it('labels a group by what became of its requests', () => {
    const card = (n: number, state: ControllerEvent['state']) => ({ event: event(n, { state }), steps: [] });
    expect(groupLabel([card(1, 'done'), card(2, 'declined'), card(3, 'in_work'), card(4, 'new')])).toBe(
      '2 requests handled · 1 in work · 1 waiting',
    );
    expect(groupLabel([card(1, 'new'), card(2, 'new')])).toBe('2 requests · 2 waiting');
  });
});

describe('the card of a request from a run', () => {
  const card = (e: ControllerEvent, open: boolean | undefined, item?: InboxItem): string => {
    const node: ReactNode = (
      <WorkerEvents
        cards={[{ event: e, steps: [tool(2, 1)] }]}
        openOf={() => open}
        onToggle={() => {}}
        renderSteps={() => null}
      />
    );
    return renderInMode(node, 'simple', { seed: (c) => item && c.setQueryData(['inbox', 'item', item.id], item) });
  };

  it('is folded: who asks, what, the state and the outcome; no thread', () => {
    const t = text(card(event(2, { note: 'Moved it to M3.' }), undefined));
    for (const s of ['dev run 2', 'Request 2', 'done', 'Moved it to M3.']) expect(t).toContain(s);
    expect(t).not.toContain('reply 2');
  });

  it('opened: the request, the thread, the work and a box to write in', () => {
    const thread = [...event(2).thread, { by: 'owner', text: 'Why M3?', at: ts(9), waiting: true }];
    const html = card(event(2, { thread }), true);
    const t = text(html);
    for (const s of ['Please do 2', 'reply 2', 'You', 'Why M3?', 'waits for the controller', 'work · 1 step']) {
      expect(t).toContain(s);
    }
    expect(html).toContain('aria-label="Write in the thread: Request 2"');
  });

  it('needing the owner: open, with what to decide and the answers of its inbox item', () => {
    const item = {
      id: 'ITEM',
      type: 'question',
      status: 'open',
      title: 'Request 2',
      context: '',
      options: [
        { key: 'done', label: 'Yes, go ahead' },
        { key: 'declined', label: 'No' },
      ],
      default_option: null,
      recommended: null,
      auto_resolve_at: null,
      task_ids: [],
      thread: [],
    } as unknown as InboxItem;
    const e = event(2, {
      state: 'needs_you',
      note: 'May it buy the licence?',
      needs_owner_at: ts(3),
      inbox_item_id: 'ITEM',
    });
    const html = card(e, undefined, item);
    const t = text(html);
    for (const s of ['needs you', 'May it buy the licence?', 'Yes, go ahead', 'Open in the Inbox', 'reply 2']) {
      expect(t).toContain(s);
    }
    expect(html).toContain('data-asks="true"');
  });
});
