// Transcript renderer (task 65): fixtures from Claude and Codex render to messages, tool rows with results, diffs,
// todos and usage; expanded rows show input, diff and output; markup in messages is escaped; long transcripts mount a
// window of rows only.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildBlocks, type Block } from './model.js';
import { claudeFixture, codexFixture, syntheticTranscript } from './testing.js';
import { imageSrc, TranscriptView } from './Transcript.js';
import { INITIAL_ROWS, shiftedTop } from './VirtualList.js';

const render = (blocks: Block[], opts: { live?: boolean; expanded?: string[] } = {}) =>
  renderToString(<TranscriptView blocks={blocks} live={opts.live ?? false} defaultExpanded={opts.expanded ?? []} />);

describe('transcript view (task 65)', () => {
  it('renders a Claude fixture: session, collapsed tool row with result summary, message, usage, finished turn', () => {
    const { items, facts } = claudeFixture();
    const html = render(buildBlocks(items, facts));
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain('session ab830ce3-7e86');
    expect(html).toContain('>Read<');
    expect(html).toContain('/workspace/note.txt');
    expect(html).toContain('ok · 2 lines');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('the secret word is pineapple'); // collapsed
    expect(html).toContain('pineapple');
    expect(html).toContain('turn finished');
    expect(html).toContain('claude-haiku-5-5');
    // The summary counts match the filter chips (the finished turn counts as a message, task 342).
    expect(html).toMatch(/2 msg · 1 tool</);
  });

  it('expanded Claude tool row shows the result output', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    const tool = blocks.find((b) => b.type === 'tool')!;
    const html = render(blocks, { expanded: [tool.key] });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('the secret word is pineapple');
    expect(html).toContain('result · ok · 2 lines');
  });

  it('renders a Codex fixture: shell with output, MCP label, file change, todo list', () => {
    const { items, facts } = codexFixture();
    const blocks = buildBlocks(items, facts);
    const shell = blocks.find((b) => b.type === 'tool')!;
    const html = render(blocks, { expanded: [shell.key] });
    expect(html).toContain('>shell<');
    expect(html).toContain('the secret word is mango');
    expect(html).toContain('playwright · browser_navigate');
    expect(html).toContain('apply_patch');
    expect(html).toContain('Todos');
    expect(html).toContain('1/1 done');
    expect(html).toContain('read note');
  });

  it('diffs, vibem diamond, owner steer, limit and auth error', () => {
    const blocks = buildBlocks([
      {
        seq: 1,
        at: '2026-11-25T10:00:00Z',
        events: [
          {
            kind: 'tool',
            name: 'Edit',
            input: {
              file_path: 'src/vat.ts',
              old_string: 'const rate = 0.2;',
              new_string: 'const rate = rates[country];',
            },
          },
          { kind: 'tool', name: 'mcp__vibem__task_update', input: { key: 'SH-12' } },
          { kind: 'owner', action: 'steer', text: 'Use the EU VAT table', by: 'owner' },
          {
            kind: 'limit',
            message: 'usage limit reached (five_hour)',
            resetAt: '2026-11-25T12:00:00Z',
            reason: 'usage',
          },
          { kind: 'error', message: 'authentication_failed: token expired', reason: 'auth' },
        ],
      },
    ]);
    const html = render(blocks, { expanded: [blocks[0]!.key] });
    expect(html).toContain('src/vat.ts');
    expect(html).toContain('+1');
    expect(html).toContain('−1');
    expect(html).toContain('color-mix(in srgb, var(--green) 12%, transparent)');
    expect(html).toContain('style="color:var(--ac)">const</span>');
    expect(html).toContain('aria-label="VibeMachine tool"');
    expect(html).toContain('owner · steer');
    expect(html).toContain('Use the EU VAT table');
    expect(html).toContain('Usage limit reached');
    expect(html).toContain('Login failed — re-login the account');
  });

  it('escapes markup in messages and never links unsafe protocols', () => {
    const blocks = buildBlocks([
      {
        seq: 1,
        at: '2026-11-25T10:00:00Z',
        events: [{ kind: 'text', text: '<img src=x onerror=alert(1)> [click](javascript:alert(1)) **ok**' }],
      },
    ]);
    const html = render(blocks);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<strong class="font-semibold">ok</strong>');
  });

  it('5k-event transcript mounts only a window of rows; a live run opens at the end', () => {
    const { items, facts } = syntheticTranscript(5000);
    const blocks = buildBlocks(items, facts);
    expect(blocks).toHaveLength(5000);
    const t0 = performance.now();
    const html = render(blocks, { live: true });
    const ms = performance.now() - t0;
    expect(html.match(/data-vkey=/g)).toHaveLength(INITIAL_ROWS);
    expect(html).toContain(`data-vkey="${blocks.at(-1)!.key}"`);
    expect(html).not.toContain(`data-vkey="${blocks[0]!.key}"`);
    expect(ms).toBeLessThan(1500);
    // A finished run opens at the start.
    expect(render(blocks)).toContain(`data-vkey="${blocks[0]!.key}"`);
  });

  it('empty and loading states', () => {
    expect(render([], { live: true })).toContain('The agent has not said anything yet');
    expect(renderToString(<TranscriptView blocks={[]} loading />)).toContain('Loading the transcript');
    expect(renderToString(<TranscriptView blocks={[]} error="boom" />)).toContain(
      'Transcript could not be loaded: boom',
    );
  });

  it('only raster base64 images become data URLs', () => {
    expect(imageSrc({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(imageSrc({ mediaType: 'image/svg+xml', data: 'PHN2Zz4=' })).toBeNull();
    expect(imageSrc({ mediaType: 'image/png', data: '"><script>' })).toBeNull();
  });
});

describe('virtual list scroll shift (task 538)', () => {
  it('keeps the view still when rows above change height', () => {
    expect(shiftedTop({ top: 1000, height: 800, scrollHeight: 4000 }, 120)).toBe(1120);
    expect(shiftedTop({ top: 1000, height: 800, scrollHeight: 4000 }, -120)).toBe(880);
    expect(shiftedTop({ top: 50, height: 800, scrollHeight: 4000 }, -120)).toBe(0);
    expect(shiftedTop({ top: 1000, height: 800, scrollHeight: 4000 }, 0)).toBeNull();
  });
  it('stays at the end when rows above shrank there (the browser already clamped the position)', () => {
    expect(shiftedTop({ top: 2000, height: 800, scrollHeight: 2800 }, -240)).toBeNull();
    // Growth at the end still shifts (nothing was clamped).
    expect(shiftedTop({ top: 2000, height: 800, scrollHeight: 3040 }, 240)).toBe(2240);
  });
});
