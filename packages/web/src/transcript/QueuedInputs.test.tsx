// Queued messages of a session (task VM-173): where owner messages sit with their delivery state; the Queued block.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { chatRequestMessage, type RunInputList, type RunInputRecord } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { deliveryKey, mergeByTime, ownerBlocks } from './owner.js';
import { QueuedInputs, QueuedItem, queuedHint, queuedOf, queueRows } from './QueuedInputs.js';
import type { Block } from './model.js';
import { OwnerEditProvider } from './ownerEdit.js';
import { TranscriptView } from './Transcript.js';

const ev = (id: string, ts: string, text: string, input_id?: string) => ({
  id,
  ts,
  actor: 'owner',
  data: { text, ...(input_id ? { input_id, state: 'queued' } : {}) },
});
const rec = (id: string, state: RunInputRecord['state'], extra: Partial<RunInputRecord> = {}): RunInputRecord => ({
  id,
  run_id: 'R1',
  text: `text ${id}`,
  actor: 'owner',
  state,
  created_at: '2026-12-01T10:00:00.000Z',
  delivered_at: null,
  dropped_at: null,
  drop_reason: null,
  ...extra,
});

const running = { id: 'R1', status: 'running', mode: 'chat', provider: 'claude', session_ref: 'S1' } as const;

describe('ownerBlocks with delivery (task VM-173)', () => {
  it('queued left out, delivered at its delivery time with the final text, dropped marked; old events unchanged', () => {
    const events = [
      ev('E1', '2026-12-01T10:00:00.000Z', 'plain, before VM-172'),
      ev('E2', '2026-12-01T10:01:00.000Z', 'sent mid-turn', 'I2'),
      ev('E3', '2026-12-01T10:02:00.000Z', 'still waiting', 'I3'),
      ev('E4', '2026-12-01T10:03:00.000Z', 'removed', 'I4'),
    ];
    const blocks = ownerBlocks(events, [
      rec('I2', 'delivered', { text: 'sent mid-turn, edited', delivered_at: '2026-12-01T10:05:00.000Z' }),
      rec('I3', 'queued'),
      rec('I4', 'dropped', { text: 'removed', drop_reason: 'session ended' }),
    ]);
    expect(blocks.map((b) => [b.at.slice(11, 16), b.type === 'owner' ? [b.text, b.dropped ?? null] : null])).toEqual([
      ['10:00', ['plain, before VM-172', null]],
      ['10:03', ['removed', 'session ended']],
      ['10:05', ['sent mid-turn, edited', null]],
    ]);
    // In the list after the agent output it never saw: the turn's answer at 10:04 comes first.
    const answer = {
      type: 'text',
      key: 't',
      seq: 1,
      at: '2026-12-01T10:04:00.000Z',
      text: 'answer',
    } as unknown as Block;
    expect(mergeByTime([answer], blocks).map((b) => b.key)).toEqual(['input-E1', 'input-E4', 't', 'input-E2']);
    // Without delivery records (not loaded): as before.
    expect(ownerBlocks(events).map((b) => b.at.slice(11, 16))).toEqual(['10:00', '10:01', '10:02', '10:03']);
  });
  // Task VM-1416: queued messages delivered together are one bubble; a cancelled one is gone from the chat.
  const typed = (type: string, id: string, ts: string, data: Record<string, unknown>) => ({
    id,
    ts,
    type,
    actor: type === 'run.input' ? 'owner' : 'system',
    data,
  });
  const three = [
    typed('run.input', 'E1', '2026-12-01T10:01:00.000Z', { text: 'one', input_id: 'I1', state: 'queued' }),
    typed('run.input', 'E2', '2026-12-01T10:02:00.000Z', { text: 'two', input_id: 'I2', state: 'queued' }),
    typed('run.input', 'E3', '2026-12-01T10:03:00.000Z', { text: 'three', input_id: 'I3', state: 'queued' }),
  ];
  const at = '2026-12-01T10:05:00.000Z';

  it('three messages delivered together are one owner bubble with three parts, in order, at the delivery time', () => {
    const blocks = ownerBlocks(three, [
      rec('I1', 'delivered', { text: 'one', delivered_at: at, group: 'I1' }),
      rec('I2', 'delivered', { text: 'two', delivered_at: at, group: 'I1' }),
      rec('I3', 'delivered', { text: 'three, edited', delivered_at: at, group: 'I1' }),
    ]);
    expect(blocks).toHaveLength(1);
    const [b] = blocks;
    expect(b).toMatchObject({ type: 'owner', key: 'input-E1', at, text: 'one\n\ntwo\n\nthree, edited' });
    expect(b!.type === 'owner' && b.parts?.map((p) => p.text)).toEqual(['one', 'two', 'three, edited']);
    const html = renderToString(<TranscriptView blocks={blocks} defaultExpanded={[]} />);
    expect(html.match(/data-owner-message/g)).toHaveLength(1);
    expect(html).toContain('data-owner-parts="3"');
    expect(html.match(/data-owner-part="true"/g)).toHaveLength(3);
    expect(html.indexOf('>one<')).toBeLessThan(html.indexOf('>two<'));
    expect(html.indexOf('>two<')).toBeLessThan(html.indexOf('three, edited'));
  });

  it('without the delivery records (a master restart) the run.input.* events group and drop them', () => {
    const blocks = ownerBlocks([
      ...three,
      typed('run.input.updated', 'E4', '2026-12-01T10:03:30.000Z', { input_id: 'I3', text: 'three, edited' }),
      typed('run.input.dropped', 'E5', '2026-12-01T10:04:00.000Z', { input_id: 'I2', reason: 'cancelled' }),
      ...['I1', 'I3'].map((id, i) =>
        typed('run.input.delivered', `E${6 + i}`, at, { input_id: id, delivered_at: at, together: 2, group: 'I1' }),
      ),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type === 'owner' && blocks[0].parts?.map((p) => p.text)).toEqual(['one', 'three, edited']);
    expect(blocks[0]!.at).toBe(at);
  });

  it('a queued message cancelled by its sender is gone from the transcript; other drops stay marked', () => {
    const blocks = ownerBlocks(three, [
      rec('I1', 'delivered', { text: 'one', delivered_at: at }),
      rec('I2', 'dropped', { text: 'two', drop_reason: 'cancelled' }),
      rec('I3', 'dropped', { text: 'three', drop_reason: 'session ended' }),
    ]);
    expect(blocks.map((b) => (b.type === 'owner' ? [b.text, b.dropped ?? null] : null))).toEqual([
      ['three', 'session ended'],
      ['one', null],
    ]);
    const html = renderToString(<TranscriptView blocks={blocks} defaultExpanded={[]} />);
    expect(html).not.toContain('>two<');
  });
});

// VM-2631: a session that ended has no queue; what it never got must not look delivered.
describe('ownerBlocks of an ended session (VM-2631)', () => {
  const typed = (type: string, id: string, ts: string, data: Record<string, unknown>) => ({
    ...ev(id, ts, ''),
    type,
    data,
  });
  const sent = [
    typed('run.input', 'E1', '2026-12-01T10:01:00.000Z', { text: 'got it', input_id: 'I1', state: 'queued' }),
    typed('run.input.delivered', 'E2', '2026-12-01T10:02:00.000Z', {
      input_id: 'I1',
      delivered_at: '2026-12-01T10:02:00.000Z',
    }),
    typed('run.input', 'E3', '2026-12-01T10:03:00.000Z', { text: 'live', input_id: 'I2', state: 'delivered' }),
    typed('run.input', 'E4', '2026-12-01T10:04:00.000Z', { text: 'waiting', input_id: 'I3', state: 'queued' }),
  ];
  const states = (...args: Parameters<typeof ownerBlocks>) =>
    ownerBlocks(...args).map((b) => (b.type === 'owner' ? [b.text, b.dropped ?? null] : null));

  it('after a reload (events only) the dropped message says why, one without any outcome too', () => {
    const drop = typed('run.input.dropped', 'E5', '2026-12-01T10:05:00.000Z', { input_id: 'I3', reason: 'no room' });
    expect(states([...sent, drop], undefined, true).at(-1)).toEqual(['waiting', 'no room']);
    expect(states(sent, undefined, true)).toEqual([
      ['got it', null],
      ['live', null],
      ['waiting', 'session ended'],
    ]);
    // A wake-up that failed put a message back that had counted as delivered.
    const back = typed('run.input.requeued', 'E6', '2026-12-01T10:06:00.000Z', { input_id: 'I2' });
    expect(states([...sent, back], undefined, true)[1]).toEqual(['live', 'session ended']);
  });

  it('a record read before the end that still says queued does not hide it; a sleeping session leaves it queued', () => {
    const records = [rec('I3', 'queued', { text: 'waiting' })];
    expect(states(sent, records, true).at(-1)).toEqual(['waiting', 'session ended']);
    expect(states(sent, records)).toEqual([
      ['got it', null],
      ['live', null],
    ]);
  });
});

describe('QueuedInputs (task VM-173)', () => {
  const render = (data: RunInputList, run: Parameters<typeof QueuedInputs>[0]['run'] = running) => {
    const client = new QueryClient();
    client.setQueryData(deliveryKey('R1'), data);
    return renderToString(
      <QueryClientProvider client={client}>
        <QueuedInputs run={run} />
      </QueryClientProvider>,
    );
  };

  it('the queued messages with badge, time and edit/remove; nothing without any or for an ended session', () => {
    const data: RunInputList = {
      busy: true,
      items: [
        rec('I1', 'delivered', { delivered_at: '2026-12-01T10:00:00.000Z' }),
        rec('I2', 'queued', { text: 'Also check the README.' }),
        rec('I3', 'queued', {
          text: 'И ещё: перевірте довгий текст без пробілів' + 'x'.repeat(80),
          actor: 'controller:01C',
        }),
      ],
    };
    const html = render(data);
    expect(html).toContain('aria-label="Queued messages"');
    // One group (task VM-1416): one box, the messages inside it in order.
    expect(html).toContain('these 2 go in as one message, in order, when its turn ends.');
    expect(html).toContain('data-queued-group="2"');
    expect(html.match(/data-queued-input/g)).toHaveLength(2);
    expect(html.indexOf('Also check the README.')).toBeLessThan(html.indexOf('И ещё'));
    expect(html.match(/>queued</g)).toHaveLength(2);
    expect(html).toContain('Also check the README.');
    expect(html).toContain('controller:01C');
    expect(html.match(/aria-label="Edit queued message"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Remove queued message"/g)).toHaveLength(2);
    expect(html).not.toContain('text I1');
    expect(render({ busy: false, items: [rec('I1', 'delivered')] })).toBe('');
    expect(render(data, { ...running, status: 'succeeded' })).toBe('');
    expect(queuedOf(data.items).map((i) => i.id)).toEqual(['I2', 'I3']);
  });

  it('says that a waiting /compact goes in on its own, only for the command of a Claude session (VM-2871)', () => {
    const list = (...texts: string[]): RunInputList => ({
      busy: true,
      items: texts.map((text, i) => rec(`I${i}`, 'queued', { text })),
    });
    const own = 'these 3 go in, in order, when its turn ends, with /compact on its own.';
    const together = 'these 3 go in as one message, in order, when its turn ends.';
    expect(render(list('one', '/compact keep the plan', 'two'))).toContain(own);
    expect(render(list('one', 'two', '/compact'))).toContain(own);
    expect(render(list('one', 'two', 'three'))).toContain(together);
    expect(render(list('one', '/compacted logs', 'then /compact'))).toContain(together);
    expect(render(list('one', '/compact', 'two'), { ...running, provider: 'codex' })).toContain(together);
    const idle = { ...running, status: 'idle' } as const;
    expect(render(list('one', '/compact'), idle)).toContain(
      'these 2 go in, in order and with /compact on its own, when it wakes',
    );
    expect(render(list('one', 'two'), idle)).toContain('these 2 go in, in order, when it wakes');
  });

  it('a sleeping session keeps its waiting messages with Edit and Remove and says what they wait for (VM-2631)', () => {
    const data: RunInputList = { busy: false, items: [rec('I2', 'queued', { text: 'Keep YouTube.' })] };
    const idle = { ...running, status: 'idle' } as const;
    const html = render(data, idle);
    expect(html).toContain('Keep YouTube.');
    expect(html).toContain('aria-label="Edit queued message"');
    expect(html).toContain('aria-label="Remove queued message"');
    expect(html).toContain('the session sleeps; it goes in when the session wakes');
    expect(queuedHint({ ...idle, session_ref: null }, ['a'])).toMatch(/can't wake; start a new chat for it/);
    expect(queuedHint({ ...idle, session_ref: null, mode: 'controller' }, ['a', 'b'])).toMatch(
      /starts a new one without them/,
    );
  });
});

describe('a queued answer to a chat request (task VM-1417)', () => {
  it('reads as the request title and one line per question plus the note; the JSON only behind the toggle', () => {
    const id = '01M9841QFTFPR8PNW6DTQHQ0VP';
    const text = chatRequestMessage(
      {
        id,
        kind: 'questions',
        spec: {
          title: 'Rollout',
          questions: [{ id: 'when', question: 'When?', options: ['Now', 'Later'], multi: false }],
        },
      },
      { answers: { when: { selected: ['Later'] } }, note: 'after the backup' },
    );
    const client = new QueryClient();
    client.setQueryData(deliveryKey('R1'), { busy: true, items: [rec('I1', 'queued', { text })] });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <QueuedInputs run={running} />
      </QueryClientProvider>,
    );
    expect(html).toContain(`data-queued-answer="${id}"`);
    expect(html).toContain('Rollout');
    expect(html).toMatch(/when(<!-- -->)? → <\/span><span[^>]*>Later/);
    expect(html).toMatch(/Note(<!-- -->)? → <\/span><span[^>]*>after the backup/);
    // The raw message is in the collapsed details only; an answer has no Edit.
    expect(html).toContain('Message for the agent');
    expect(html.replace(/<pre[\s\S]*?<\/pre>/g, '')).not.toContain('```json');
    expect(html).not.toContain('aria-label="Edit queued message"');
    expect(html).toContain('aria-label="Remove queued message"');
  });
});

describe('a message that leaves the queue while it is edited (VM-2659)', () => {
  const item = rec('I2', 'queued', { text: 'old text' });
  const edits = { I2: { item, text: 'new text' } };
  const rows = (items: RunInputRecord[] | undefined, live = true, e: Parameters<typeof queueRows>[3] = edits) =>
    queueRows('R1', live, items, e).map((r) => [r.item.id, r.gone]);

  it('keeps its row, in its place, and says what became of it', () => {
    const later = rec('I3', 'queued', { created_at: '2026-12-01T10:01:00.000Z' });
    expect(rows([item, later])).toEqual([
      ['I2', null],
      ['I3', null],
    ]);
    expect(rows([{ ...item, state: 'delivered' }, later])).toEqual([
      ['I2', expect.stringContaining('went to the agent')],
      ['I3', null],
    ]);
    expect(rows([{ ...item, state: 'dropped', drop_reason: 'cancelled' }])[0]![1]).toContain('was removed');
    expect(rows([{ ...item, state: 'dropped', drop_reason: 'session ended' }])[0]![1]).toContain('session ended');
    // The session is over, its last read still calls the message queued.
    expect(rows([item], false)[0]![1]).toContain('session ended');
    // A fresh session that never had it; a list that is not read yet says nothing.
    expect(rows([])[0]![1]).toContain('left the queue');
    expect(rows(undefined)).toEqual([['I2', null]]);
  });

  it('an edit that changed nothing goes with its message', () => {
    const sent = [{ ...item, state: 'delivered' as const }];
    expect(rows(sent, true, { I2: { item, text: ' old text ' } })).toEqual([]);
    expect(rows(sent, true, { I2: { item, text: ' ' } })).toEqual([]);
  });

  it('offers a new message, an edit of the sent one when that is allowed, and Discard instead of Save', () => {
    const html = (inputId: string | null, onSend?: () => Promise<unknown>) =>
      renderToString(
        <QueryClientProvider client={new QueryClient()}>
          <OwnerEditProvider value={{ inputId, editing: null, start: () => undefined }}>
            <QueuedItem
              item={item}
              requests={[]}
              editing="new text"
              setEditing={() => undefined}
              gone="It went."
              {...(onSend ? { onSend } : {})}
            />
          </OwnerEditProvider>
        </QueryClientProvider>,
      );
    const all = html('I2', async () => undefined);
    expect(all).toContain('It went. Your text is still here.');
    expect(all).toMatch(/<textarea[^>]*>new text</);
    for (const b of ['Discard', 'Edit the sent message', 'Send as new message'])
      expect(all).toContain(`>${b}</button>`);
    expect(all).not.toContain('>Save</button>');
    const closed = html(null);
    expect(closed).not.toContain('Edit the sent message');
    expect(closed).not.toContain('Send as new message');
    expect(closed).toContain('>Discard</button>');
  });
});
