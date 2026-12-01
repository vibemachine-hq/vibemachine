// Queued messages of a session (task VM-173): where owner messages sit with their delivery state; the Queued block.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RunInputList, RunInputRecord } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { deliveryKey, mergeByTime, ownerBlocks } from './owner.js';
import { QueuedInputs, queuedOf } from './QueuedInputs.js';
import type { Block } from './model.js';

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
      rec('I4', 'dropped', { text: 'removed', drop_reason: 'cancelled' }),
    ]);
    expect(blocks.map((b) => [b.at.slice(11, 16), b.type === 'owner' ? [b.text, b.dropped ?? null] : null])).toEqual([
      ['10:00', ['plain, before VM-172', null]],
      ['10:03', ['removed', 'cancelled']],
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
});

describe('QueuedInputs (task VM-173)', () => {
  const render = (data: RunInputList, live = true) => {
    const client = new QueryClient();
    client.setQueryData(deliveryKey('R1'), data);
    return renderToString(
      <QueryClientProvider client={client}>
        <QueuedInputs runId="R1" live={live} />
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
    expect(html).toContain('they go in together, in order, when its turn ends.');
    expect(html.match(/>queued</g)).toHaveLength(2);
    expect(html).toContain('Also check the README.');
    expect(html).toContain('controller:01C');
    expect(html.match(/aria-label="Edit queued message"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Remove queued message"/g)).toHaveLength(2);
    expect(html).not.toContain('text I1');
    expect(render({ busy: false, items: [rec('I1', 'delivered')] })).toBe('');
    expect(render(data, false)).toBe('');
    expect(queuedOf(data.items).map((i) => i.id)).toEqual(['I2', 'I3']);
  });
});
