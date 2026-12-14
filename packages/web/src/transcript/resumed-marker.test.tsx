// VM-1771: the opening message of a session that continues a lost one is marked "Resumed after a lost session".
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ownerBlocks } from './owner.js';
import { RESUMED_NOTE, TranscriptView } from './Transcript.js';

const event = (data: Record<string, unknown>, id: string) => ({
  id,
  type: 'run.input',
  ts: '2026-12-13T10:00:00.000Z',
  actor: 'owner',
  data,
});

describe('resumed after a lost session (VM-1771)', () => {
  it('marks the opening message that carries resumed_from; other messages stay plain bubbles', () => {
    const blocks = ownerBlocks([
      event(
        { text: 'runs started failing', input_id: 'I1', started: true, resumed_from: '01M9JA4H10SN119HB753B721SB' },
        'E1',
      ),
      event({ text: 'and the gate?', input_id: 'I2' }, 'E2'),
    ]);
    expect(blocks[0]).toMatchObject({ type: 'owner', resumedFrom: '01M9JA4H10SN119HB753B721SB' });
    expect(blocks[1]).not.toHaveProperty('resumedFrom');
    const html = renderToString(<TranscriptView blocks={blocks} defaultExpanded={[]} />);
    expect(html.split(RESUMED_NOTE).length - 1).toBeGreaterThanOrEqual(1);
    expect(html).toContain('role="separator"');
    // The owner's message is shown as sent, without the resume block the agent got in front of it.
    expect(html).toContain('runs started failing');
    expect(html).not.toContain('[VibeMachine]');
    const plain = renderToString(<TranscriptView blocks={[blocks[1]!]} defaultExpanded={[]} />);
    expect(plain).not.toContain(RESUMED_NOTE);
  });
});
