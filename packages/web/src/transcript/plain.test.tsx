// Simple mode's chat transcript (VM-2203): the conversation, not the session — expert mode renders as before.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildBlocks, plainItems, type Block } from './model.js';
import { claudeFixture } from './testing.js';
import { TranscriptView } from './Transcript.js';

const at = (s: number) => `2026-11-29T10:00:${String(s).padStart(2, '0')}Z`;
const tool = (seq: number, name: string, input: Record<string, unknown>) => ({
  seq,
  at: at(seq),
  events: [{ kind: 'tool', name, input }],
});
const text = (seq: number, t: string) => ({ seq, at: at(seq), events: [{ kind: 'text', text: t }] });
const failed = (blocks: Block[], args: string) =>
  blocks.map((x) =>
    x.type === 'tool' && x.args.includes(args)
      ? { ...x, result: { ok: false, text: 'FAIL src/a.test.ts', images: [], exitCode: 1 } }
      : x,
  );
const shape = (items: ReturnType<typeof plainItems>) =>
  items.map((b) => (b.type === 'group' ? `steps:${b.tools.length}` : b.type));

describe('plain transcript items (VM-2203)', () => {
  it('drops session, usage and finished-turn rows; every run of tool calls folds, even one', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    expect(blocks.map((b) => b.type)).toEqual(expect.arrayContaining(['session', 'usage', 'result', 'tool']));
    const plain = plainItems(blocks);
    expect(shape(plain)).not.toContain('session');
    expect(shape(plain)).not.toContain('usage');
    expect(shape(plain)).not.toContain('result');
    expect(shape(plain)).toContain('steps:1');
    expect(shape(plain)).not.toContain('tool');
  });

  it('a failed call is never folded: it splits the run and stays a row of its own', () => {
    const blocks = failed(
      buildBlocks([
        text(1, 'Looking.'),
        tool(2, 'Bash', { command: 'ls src' }),
        tool(3, 'Bash', { command: 'pnpm test' }),
        tool(4, 'Read', { file_path: 'src/a.ts' }),
        tool(5, 'Read', { file_path: 'src/b.ts' }),
        text(6, 'Done.'),
      ]),
      'pnpm test',
    );
    expect(shape(plainItems(blocks))).toEqual(['message', 'steps:1', 'tool', 'steps:2', 'message']);
  });

  it('renders per mode: expert keeps the session detail, simple shows "n steps" and the reply only', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    const expert = renderToString(<TranscriptView blocks={blocks} />);
    const simple = renderToString(<TranscriptView blocks={blocks} plain />);
    for (const s of ['session ab830ce3-7e86', 'turn finished', 'data-testid="usage-line"', '>Read<']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(simple).toContain('1 step');
    expect(simple).toContain('pineapple'); // the reply stays
    // No filter chips, Expand all or stats inline either.
    expect(expert).toContain('Expand all tool calls');
    expect(simple).not.toContain('Expand all tool calls');
    expect(simple).not.toMatch(/\d+ msg · /);
  });

  it('a failed turn stays in simple mode; a failed call shows as a row', () => {
    const blocks = failed(
      buildBlocks([text(1, 'Running the tests.'), tool(2, 'Bash', { command: 'pnpm test' })]),
      'pnpm test',
    );
    const failedTurn = {
      type: 'result',
      key: 'r-9',
      seq: 9,
      at: at(9),
      ok: false,
      summary: null,
    } as unknown as Block;
    const html = renderToString(<TranscriptView blocks={[...blocks, failedTurn]} plain />);
    expect(html).toContain('turn failed');
    expect(html).toContain('exit 1');
    expect(html).not.toContain('steps');
  });
});
