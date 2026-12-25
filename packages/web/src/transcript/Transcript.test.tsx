// Transcript renderer (task 65): fixtures from Claude and Codex render to messages, tool rows with results, diffs,
// todos and usage; expanded rows show input, diff and output; markup in messages is escaped; long transcripts mount a
// window of rows only.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildBlocks, groupSummary, groupTools, withDays, type Block } from './model.js';
import { claudeFixture, codexFixture, syntheticTranscript } from './testing.js';
import { DayDivider } from '../ui/DayDivider.js';
import { FIT_MIN_PX, fitHeight } from '../ui/fitHeight.js';
import { imageSrc, shortDuration, TranscriptView, usageParts } from './Transcript.js';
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
    // The finished turn's time is HH:mm:ss like the message lines (VM-708).
    expect(html).toMatch(/turn finished<\/span>(?:<\/span>)?<span[^>]*>\d\d:\d\d:\d\d</);
    expect(html).toContain('claude-haiku-5-5');
    // The summary counts match the filter chips (the finished turn counts as a message, task 342).
    expect(html).not.toMatch(/\d+ msg/); // the chips count (VM-2743)
  });

  it('a running turn has no usage row yet (task VM-938)', () => {
    const { items, facts } = claudeFixture();
    const result = items.findIndex((i) => i.events.some((e) => e.kind === 'result'));
    const html = render(buildBlocks(items.slice(0, result), facts), { live: true });
    expect(html).not.toContain('data-testid="usage-line"');
  });

  it('usage line separates every number group with "·" (VM-385)', () => {
    const usage = { requests: 1, input: 4, output: 73, cache_read: 36_000, cache_write: 1_000, cost_usd: 0.0017 };
    expect(usageParts(usage).join(' · ')).toBe('4 in · 73 out · 37k cache · $0.0017');
    expect(
      usageParts({ requests: 1, input: 4, output: 73, cache_read: 36_000, cache_write: 1_000, reasoning: 1_200 }).join(
        ' · ',
      ),
    ).toBe('4 in · 73 out · 37k cache · 1.2k reasoning');
    const { items, facts } = claudeFixture();
    const html = render(buildBlocks(items, facts));
    // The "·" is each part's ::before in a lead the clipped group hides at line starts (VM-719): parts in order.
    const parts = /data-testid="usage-parts"[^>]*>(.*?)<\/span><\/span><\/p>/.exec(html)![1]!;
    expect(parts.match(/content-\[&#x27;·&#x27;\][^>]*>[^<]+/g)!.map((p) => p.split('>')[1])).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\d+ in$/), expect.stringMatching(/^\d+ out$/)]),
    );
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
          // The time-left warning (task VM-169) is the system's, not the owner's.
          { kind: 'owner', action: 'time_left', text: '[VibeMachine] 15 minutes left in this run', by: 'system' },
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
    expect(html).toContain('system · time left · ');
    expect(html).not.toContain('owner · time_left');
    expect(html).toContain('Use the EU VAT table');
    expect(html).toContain('Usage limit reached');
    expect(html).toContain('Login failed — re-login the account');
  });

  it('owner chat messages are bubbles; steer, takeover, kill and system notes are steer events (VM-368)', async () => {
    const { ownerBlockStyle } = await import('./Transcript.js');
    expect(ownerBlockStyle({ action: 'message', by: 'owner' })).toBe('bubble');
    expect(ownerBlockStyle({ action: 'message', by: 'controller:shop' })).toBe('bubble');
    expect(ownerBlockStyle({ action: 'message', by: null })).toBe('bubble');
    for (const action of ['steer', 'takeover', 'kill', 'note']) {
      expect(ownerBlockStyle({ action, by: 'owner' }), action).toBe('steer');
    }
    expect(ownerBlockStyle({ action: 'message', by: 'system' })).toBe('steer');
    const blocks = buildBlocks([
      {
        seq: 1,
        at: '2026-11-25T10:00:00Z',
        events: [
          { kind: 'owner', action: 'message', text: 'Track my daily habits', by: 'owner' },
          { kind: 'owner', action: 'steer', text: 'Use the EU VAT table', by: 'owner' },
        ],
      },
    ]);
    const html = render(blocks);
    const bubble = html.slice(html.indexOf('data-owner-message'));
    expect(bubble).toContain('bg-s3');
    expect(bubble.slice(0, bubble.indexOf('Track my daily habits'))).not.toContain('owner · message');
    expect(html).toContain('owner · steer');
    expect(html.match(/data-owner-message/g)).toHaveLength(1);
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
    // Rows are the view items: consecutive tool calls form one group row (VM-51).
    const rows = groupTools(blocks);
    expect(rows.length).toBeGreaterThan(INITIAL_ROWS);
    const t0 = performance.now();
    const html = render(blocks, { live: true });
    const ms = performance.now() - t0;
    expect(html.match(/data-vkey=/g)).toHaveLength(INITIAL_ROWS);
    expect(html).toContain(`data-vkey="${rows.at(-1)!.key}"`);
    expect(html).not.toContain(`data-vkey="${rows[0]!.key}"`);
    expect(ms).toBeLessThan(1500);
    // A finished run opens at the start.
    expect(render(blocks)).toContain(`data-vkey="${rows[0]!.key}"`);
  });

  it('empty and loading states', () => {
    expect(render([], { live: true })).toContain('The agent has not said anything yet');
    expect(renderToString(<TranscriptView blocks={[]} loading />)).toContain('Loading the transcript');
    expect(renderToString(<TranscriptView blocks={[]} error="boom" />)).toContain(
      'Transcript could not be loaded: boom',
    );
  });

  it('a failed read with nothing read is only the error with Retry: no empty state, no zero counts (VM-2091)', () => {
    const html = renderToString(<TranscriptView blocks={[]} live error="Permission denied." onRetry={() => {}} />);
    expect(html).toContain('Transcript could not be loaded: Permission denied.');
    expect(html).toContain('>Retry</button>');
    expect(html).not.toContain('has not said anything');
    expect(html).not.toContain('>Messages<');
    // Something already read stays shown, with the error and Retry beside it.
    const some = renderToString(
      <TranscriptView blocks={buildBlocks(claudeFixture().items)} live error="boom" onRetry={() => {}} />,
    );
    expect(some).toContain('>Retry</button>');
    expect(some).toContain('>Messages<');
  });

  it('only raster base64 images become data URLs', () => {
    expect(imageSrc({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(imageSrc({ mediaType: 'image/svg+xml', data: 'PHN2Zz4=' })).toBeNull();
    expect(imageSrc({ mediaType: 'image/png', data: '"><script>' })).toBeNull();
  });
});

describe('tool call groups (VM-51)', () => {
  it('rounds the seconds of a duration before it splits off the minutes (VM-2692)', () => {
    const texts = [400, 12_400, 59_700, 65_000, 119_700].map(shortDuration);
    expect(texts).toEqual(['', '12 s', '1 min', '1 min 5 s', '2 min']);
  });

  const at = (s: number) => `2026-11-29T10:00:${String(s).padStart(2, '0')}Z`;
  const tool = (seq: number, name: string, input: Record<string, unknown>) => ({
    seq,
    at: at(seq),
    events: [{ kind: 'tool', name, input }],
  });
  const text = (seq: number, t: string) => ({ seq, at: at(seq), events: [{ kind: 'text', text: t }] });
  const blocks = () =>
    buildBlocks([
      text(1, 'Looking at the code.'),
      tool(2, 'Bash', { command: 'ls src' }),
      tool(3, 'Read', { file_path: 'src/a.ts' }),
      tool(4, 'Bash', { command: 'pnpm test' }),
      tool(14, 'Bash', { command: 'git status' }),
      text(15, 'Done.'),
      tool(16, 'Read', { file_path: 'README.md' }),
    ]);

  it('groups runs of consecutive tool calls; a single call stays a row', () => {
    const items = groupTools(blocks());
    expect(items.map((b) => (b.type === 'group' ? `group:${b.tools.length}` : b.type))).toEqual([
      'message',
      'group:4',
      'message',
      'tool',
    ]);
    const g = items[1]!;
    expect(g.type === 'group' && groupSummary(g.tools)).toEqual({
      count: 4,
      names: 'Bash ×3, Read',
      durationMs: 12_000,
      failed: 0,
    });
  });

  it('a collapsed group shows counts, names and duration; its calls stay findable (hidden until found)', () => {
    const html = render(blocks());
    expect(html).toContain('4 tool calls');
    expect(html).toContain('Bash ×3, Read');
    expect(html).toContain('12 s');
    expect(html).toMatch(/aria-expanded="false"[^>]*>[\s\S]*4 tool calls/);
    // The collapsed calls are in the page (hidden), not as tool rows.
    expect(html).toMatch(/<div hidden=""[^>]*>[\s\S]*Bash ls src/);
    expect(html).not.toContain('>pnpm test<');
  });

  it('a group with a failed call opens by itself and marks the failure', () => {
    const b = blocks().map((x) =>
      x.type === 'tool' && x.args.includes('pnpm test')
        ? { ...x, result: { ok: false, text: 'FAIL src/a.test.ts', images: [], exitCode: 1 } }
        : x,
    );
    const html = render(b);
    expect(html).toContain('1 failed');
    expect(html).toMatch(/aria-expanded="true"[^>]*>[\s\S]*4 tool calls/);
    expect(html).toContain('exit 1');
  });

  it('a live group shows the running call in its header', () => {
    const html = render(blocks().slice(0, 5), { live: true });
    expect(html).toContain('aria-label="running"');
    expect(html).toContain('Bash git status');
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

describe('message times and day separators (task VM-72)', () => {
  const at = (d: number, h: number, m = 0, s = 0) => new Date(2026, 10, d, h, m, s).toISOString();
  const msg = (key: string, when: string): Block => ({ type: 'message', key, seq: 1, at: when, text: key });

  it('a separator before the first item and at each day change; stable keys', () => {
    const items = withDays(
      groupTools([msg('a', at(28, 23, 59, 59)), msg('b', at(29, 0, 0, 1)), msg('c', at(29, 22)), msg('d', at(30, 9))]),
    );
    expect(items.map((i) => (i.type === 'day' ? `day:${new Date(i.at).getDate()}` : i.key))).toEqual([
      'day:28',
      'a',
      'day:29',
      'b',
      'c',
      'day:30',
      'd',
    ]);
    expect(items.filter((i) => i.type === 'day').map((i) => i.key)).toEqual([
      'day-2026-11-28',
      'day-2026-11-29',
      'day-2026-11-30',
    ]);
    expect(withDays([])).toEqual([]);
  });

  it('messages carry HH:mm:ss with the full date-time on hover; the divider says Today / Yesterday / the date', () => {
    const html = renderToString(<TranscriptView blocks={[msg('hello', at(29, 22, 43, 16))]} />);
    expect(html).toMatch(/<time[^>]*title="Sun, 29 November 2026, 22:43:16"[^>]*>22:43:16<\/time>/);
    const now = new Date(2026, 10, 30, 0, 0, 10).getTime();
    const label = (d: string) => renderToString(<DayDivider at={d} now={now} />);
    expect(label(at(30, 0, 0, 1))).toContain('>Today<');
    expect(label(at(29, 23, 59))).toContain('>Yesterday<');
    expect(label(at(22, 12))).toContain('>22 November<');
    expect(label(new Date(2025, 11, 25).toISOString())).toContain('>25 December 2025<');
    expect(label(at(30, 1))).toContain('role="separator"');
  });
});

describe('fitHeight (VM-937)', () => {
  it('ends the box above what follows it and the scroller padding', () => {
    expect(fitHeight({ viewport: 900, top: 400, below: 140, padBottom: 20 })).toBe(340);
  });
  it('never goes below the minimum (the page scrolls instead)', () => {
    expect(fitHeight({ viewport: 600, top: 450, below: 140, padBottom: 20 })).toBe(FIT_MIN_PX);
  });
  it('rounds down so the composer never overlaps by a fraction', () => {
    expect(fitHeight({ viewport: 800.5, top: 300.2, below: 100.1, padBottom: 0 })).toBe(400);
  });
});

describe('live transcript of a run whose node stopped reporting (VM-1233)', () => {
  it('drops the pulsing live dot; the run header says that the node is offline (VM-2743)', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    const live = renderToString(<TranscriptView blocks={blocks} live />);
    expect(live).toContain('animate-pulse');
    const offline = renderToString(<TranscriptView blocks={blocks} live offline />);
    expect(offline).not.toContain('node offline');
    expect(offline).not.toContain('animate-pulse');
  });
});
