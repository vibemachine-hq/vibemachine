// Transcript model (task 65): recorded Claude Code and Codex fixtures run through the real adapters, as the node does,
// then into display blocks with the raw lines' tool results joined by seq. Plus diffs, highlighting and the loader.
import { describe, expect, it } from 'vitest';
import { diffsOfTool, lineDiff, looksLikeDiff, parseApplyPatch, parseUnified } from './diff.js';
import { highlightLine, langOf } from './highlight.js';
import { TranscriptLoader, type FetchPage } from './loader.js';
import { parseInline, parseMarkdown, safeHref } from './markdown.js';
import {
  appendItems,
  buildBlocks,
  compactionsOf,
  emptyFacts,
  foldRaw,
  resultSummary,
  sessionCommandsOf,
  statsOf,
  toolArgs,
  toolLabel,
  type Block,
  type TranscriptItem,
  withCompactionState,
} from './model.js';
import { AT, claudeFixture, codexFixture, FIXTURES } from './testing.js';

const types = (blocks: Block[]) => blocks.map((b) => b.type);

describe('transcript blocks from recorded fixtures (task 65)', () => {
  it('Claude: session, a Read tool call with its result from the raw user line, the answer, usage, result', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    expect(types(blocks)).toEqual(['session', 'tool', 'message', 'usage', 'result']);
    const tool = blocks[1] as Extract<Block, { type: 'tool' }>;
    expect(tool).toMatchObject({ name: 'Read', label: 'Read', args: '/workspace/note.txt', vibem: false });
    expect(tool.id).toBe('toolu_016oxwgunpqJFrZ84KoEN1ap');
    expect(tool.result).toMatchObject({ ok: true, images: [] });
    expect(tool.result!.text).toContain('the secret word is pineapple');
    expect(resultSummary(tool.result!)).toBe('ok · 2 lines');
    expect(blocks[2]).toMatchObject({ type: 'message', text: 'pineapple' });
    // The result repeats the last message: shown once.
    expect(blocks[4]).toMatchObject({ type: 'result', ok: true, summary: null });
    const stats = statsOf(blocks);
    expect(stats).toMatchObject({ messages: 1, tools: 1, errors: 0 });
    expect(stats.output).toBeGreaterThan(0);
  });

  it('Claude live usage (task VM-938): the running turn counts in the stats, a hidden block the result replaces', () => {
    const { items, facts } = claudeFixture();
    const result = items.findIndex((i) => i.events.some((e) => e.kind === 'result'));
    const running = buildBlocks(items.slice(0, result), facts);
    const live = running.filter((b) => b.type === 'usage');
    expect(live).toEqual([expect.objectContaining({ type: 'usage', live: true, key: 'usage-live' })]);
    expect(statsOf(running)).toMatchObject({ input: 4, output: 22, cache: 30345 + 6777, cost: null });
    // Once the result is in, only its exact figures count.
    const done = buildBlocks(items, facts);
    expect(done.filter((b) => b.type === 'usage' && b.live)).toEqual([]);
    expect(statsOf(done)).toMatchObject({ input: 4, output: 73, cache: 30345 + 6777 });
    // A call reported twice counts once; a new process keeps what a turn without a result spent.
    const call = (seq: number, id: string, output: number) => ({
      seq,
      at: AT,
      events: [
        { kind: 'usage_live', model: 'm', id, stream: '', usage: { input: 1, output, cache_read: 0, cache_write: 0 } },
      ],
    });
    const session = (seq: number, mark: object = { newProcess: true }) => ({
      seq,
      at: AT,
      events: [{ kind: 'session', sessionId: 's', ...mark }],
    });
    const blocks = buildBlocks([call(1, 'a', 2), call(2, 'a', 5), call(3, 'b', 1), session(4), call(5, 'c', 3)]);
    expect(statsOf(blocks)).toMatchObject({ input: 3, output: 9 });
    // The session line of a further turn keeps it provisional: that turn's result covers it (VM-2329).
    const usage = { input: 2, output: 8, cache_read: 0, cache_write: 0, requests: 2 };
    const exact = { seq: 4, at: AT, events: [{ kind: 'usage', model: 'm', usage }] };
    const next = buildBlocks([call(1, 'a', 5), session(2, {}), call(3, 'b', 3), exact]);
    expect(statsOf(next)).toMatchObject({ input: 2, output: 8 });
  });

  it('Claude without raw lines: tool calls render without results', () => {
    const { items } = claudeFixture();
    const tool = buildBlocks(items).find((b) => b.type === 'tool') as Extract<Block, { type: 'tool' }>;
    expect(tool.result).toBeUndefined();
    expect(tool.id).toBeUndefined();
  });

  it('Claude usage limit: a limit block with the reset time', () => {
    const { items, facts } = claudeFixture(FIXTURES.claudeLimit);
    const limit = buildBlocks(items, facts).find((b) => b.type === 'limit');
    expect(limit).toMatchObject({ type: 'limit', reason: 'usage' });
    expect((limit as Extract<Block, { type: 'limit' }>).resetAt).toMatch(/^20\d\d-/);
  });

  it('a turn refused on the limit: one notice, no failed result as the answer (task VM-645)', () => {
    const { items, facts } = claudeFixture(FIXTURES.claudeLimit);
    const blocks = buildBlocks(items, facts);
    expect(blocks.filter((b) => b.type === 'limit')).toHaveLength(1);
    expect(blocks.some((b) => b.type === 'result' && !b.ok)).toBe(false);
    expect(blocks.some((b) => b.type === 'message' && /hit your .*limit/i.test(b.text))).toBe(false);
  });

  it('Codex: shell with output and exit code, MCP call, file change, todo list, answer, usage, result', () => {
    const { items, facts } = codexFixture();
    const blocks = buildBlocks(items, facts);
    expect(types(blocks)).toEqual(['session', 'tool', 'tool', 'tool', 'todos', 'message', 'usage', 'result']);
    const [shell, mcp, patch] = blocks.slice(1, 4) as Extract<Block, { type: 'tool' }>[];
    expect(shell).toMatchObject({ name: 'shell', args: "bash -lc 'cat note.txt'", id: 'item_1' });
    expect(shell!.result).toMatchObject({ ok: true, exitCode: 0, text: 'the secret word is mango\n' });
    expect(mcp).toMatchObject({ label: 'playwright · browser_navigate', args: 'http://localhost:3000' });
    expect(patch).toMatchObject({ name: 'apply_patch', args: '/workspace/answer.txt' });
    expect(patch!.diff).toEqual([{ path: '/workspace/answer.txt', status: 'A', lines: [], add: 0, del: 0 }]);
    expect(blocks[4]).toMatchObject({ type: 'todos', todos: [{ text: 'read note', status: 'completed' }] });
    expect(blocks[5]).toMatchObject({ type: 'message', text: 'mango' });
  });

  it('Codex recorded run and an auth failure', () => {
    const rec = codexFixture(FIXTURES.codexRecorded);
    const blocks = buildBlocks(rec.items, rec.facts);
    const shell = blocks.find((b) => b.type === 'tool') as Extract<Block, { type: 'tool' }>;
    expect(shell.result?.text).toBe('the secret word is mango\n');
    const auth = codexFixture(FIXTURES.codexAuth);
    const err = buildBlocks(auth.items, auth.facts).find((b) => b.type === 'error');
    expect(err).toMatchObject({ type: 'error', auth: true });
  });

  it('TodoWrite becomes a todo list; Edit a diff; vibem calls are marked; owner and failed results', () => {
    const items: TranscriptItem[] = [
      {
        seq: 1,
        at: AT,
        events: [
          {
            kind: 'tool',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: 'Write tests', status: 'completed' },
                { content: 'Ship', status: 'in_progress' },
                { content: 'Docs', status: 'pending' },
              ],
            },
          },
          {
            kind: 'tool',
            name: 'Edit',
            input: { file_path: 'src/a.ts', old_string: 'const a = 1;\nkeep();', new_string: 'const a = 2;\nkeep();' },
          },
          { kind: 'tool', name: 'Bash', input: { command: 'vibem task done SH-12' } },
          { kind: 'tool', name: 'mcp__vibem__task_update', input: { key: 'SH-12' } },
        ],
      },
      { seq: 2, at: AT, events: [{ kind: 'owner', action: 'steer', text: 'Use the EU VAT table', by: 'owner' }] },
      { seq: 3, at: AT, events: [{ kind: 'result', ok: false, summary: 'Stopped: tests fail' }] },
    ];
    const blocks = buildBlocks(items);
    expect(types(blocks)).toEqual(['todos', 'tool', 'tool', 'tool', 'owner', 'result']);
    const edit = blocks[1] as Extract<Block, { type: 'tool' }>;
    expect(edit.diff![0]).toMatchObject({ path: 'src/a.ts', status: 'M', add: 1, del: 1 });
    expect(edit.diff![0]!.lines).toEqual([
      { k: 'del', s: 'const a = 1;' },
      { k: 'add', s: 'const a = 2;' },
      { k: 'ctx', s: 'keep();' },
    ]);
    expect((blocks[2] as Extract<Block, { type: 'tool' }>).vibem).toBe(true);
    expect((blocks[3] as Extract<Block, { type: 'tool' }>).vibem).toBe(true);
    expect(blocks[5]).toMatchObject({ ok: false, summary: 'Stopped: tests fail' });
  });

  it('Claude tool results with images and errors', () => {
    const facts = emptyFacts();
    foldRaw(
      facts,
      1,
      AT,
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't1', name: 'mcp__playwright__browser_take_screenshot', input: {} }],
        },
      }),
    );
    foldRaw(
      facts,
      2,
      AT,
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              is_error: true,
              content: [
                { type: 'text', text: 'saved' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
              ],
            },
          ],
        },
      }),
    );
    expect(facts.results.get('t1')).toEqual({
      ok: false,
      text: 'saved',
      images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
    });
    expect(resultSummary(facts.results.get('t1')!)).toBe('error · 1 line · 1 image');
  });

  it('labels and one-line args', () => {
    expect(toolLabel('mcp__vibem__task_update')).toBe('vibem · task_update');
    expect(toolArgs('Grep', { pattern: 'TODO', path: 'src' })).toBe('TODO in src');
    expect(toolArgs('Bash', { command: 'pnpm   test\n  --run' })).toBe('pnpm test --run');
    expect(toolArgs('Other', { n: 1 })).toBe('{"n":1}');
    expect(toolArgs('Task', { description: 'x'.repeat(300) })).toHaveLength(160);
  });

  it('appendItems keeps only newer entries with events', () => {
    const a: TranscriptItem[] = [{ seq: 2, at: AT, events: [{ kind: 'text', text: 'a' }] }];
    const next = appendItems(a, [
      { seq: 2, at: AT, events: [{ kind: 'text', text: 'dup' }] },
      { seq: 4, at: AT, events: [{ kind: 'text', text: 'b' }] },
      { seq: 3, at: AT, events: [] },
    ]);
    expect(next.map((e) => e.seq)).toEqual([2, 4]);
  });
});

describe('diffs', () => {
  it('line diff with context and hunk markers', () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const b = a.replace('line 10', 'line ten');
    const d = lineDiff(a, b);
    expect(d[0]).toEqual({ k: 'hunk', s: '⋯ 7 unchanged lines' });
    expect(d.filter((l) => l.k === 'del')).toEqual([{ k: 'del', s: 'line 10' }]);
    expect(d.filter((l) => l.k === 'add')).toEqual([{ k: 'add', s: 'line ten' }]);
    expect(d.at(-1)).toEqual({ k: 'hunk', s: '⋯ 6 unchanged lines' });
    expect(lineDiff('same', 'same')).toEqual([]);
  });

  it('huge edits fall back to remove-all / add-all', () => {
    const a = Array.from({ length: 1000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 1000 }, (_, i) => `b${i}`).join('\n');
    const d = lineDiff(a, b);
    expect(d.filter((l) => l.k === 'del')).toHaveLength(1000);
    expect(d.filter((l) => l.k === 'add')).toHaveLength(1000);
  });

  it('Write, MultiEdit and non-editing tools', () => {
    expect(diffsOfTool('Write', { file_path: 'n.md', content: 'a\nb' })![0]).toMatchObject({ status: 'A', add: 2 });
    const multi = diffsOfTool('MultiEdit', {
      file_path: 'x.ts',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    })![0]!;
    expect(multi).toMatchObject({ add: 2, del: 2 });
    expect(multi.lines).toContainEqual({ k: 'hunk', s: 'edit 2' });
    expect(diffsOfTool('Read', { file_path: 'x' })).toBeNull();
  });

  it('unified diffs and apply_patch text', () => {
    const git = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
    ].join('\n');
    expect(looksLikeDiff(git)).toBe(true);
    expect(looksLikeDiff('plain output\n@@ not a diff')).toBe(false);
    expect(parseUnified(git)).toEqual([
      {
        path: 'src/a.ts',
        status: 'M',
        add: 1,
        del: 1,
        lines: [
          { k: 'hunk', s: '@@ -1,2 +1,2 @@' },
          { k: 'ctx', s: 'keep' },
          { k: 'del', s: 'old' },
          { k: 'add', s: 'new' },
        ],
      },
    ]);
    // Binary records have no ---/+++ lines: the status comes from git's mode lines (VM-693).
    const binary = [
      'diff --git a/docs/new.png b/docs/new.png',
      'new file mode 100644',
      'index 0000000..1111111',
      'Binary files /dev/null and b/docs/new.png differ',
      'diff --git a/docs/cart.png b/docs/cart.png',
      'index 2222222..3333333 100644',
      'Binary files a/docs/cart.png and b/docs/cart.png differ',
      'diff --git a/old.bin b/old.bin',
      'deleted file mode 100644',
      'index 4444444..0000000',
      'Binary files a/old.bin and /dev/null differ',
      'diff --git a/empty.txt b/empty.txt',
      'new file mode 100644',
      'index 0000000..e69de29',
    ].join('\n');
    expect(parseUnified(binary).map((f) => [f.path, f.status, f.binary ?? false, f.lines.length])).toEqual([
      ['docs/new.png', 'A', true, 0],
      ['docs/cart.png', 'M', true, 0],
      ['old.bin', 'D', true, 0],
      ['empty.txt', 'A', false, 0],
    ]);
    const patch = parseApplyPatch(
      '*** Begin Patch\n*** Add File: b.txt\n+hello\n*** Delete File: c.txt\n*** End Patch',
    );
    expect(patch.map((f) => [f.path, f.status, f.add])).toEqual([
      ['b.txt', 'A', 1],
      ['c.txt', 'D', 0],
    ]);
  });
});

describe('unified diff names (VM-2810)', () => {
  const add = (header: string, plus: string, line: string) =>
    [header, 'new file mode 100644', '--- /dev/null', `+++ ${plus}`, '@@ -0,0 +1 @@', `+${line}`].join('\n');

  it('names git quotes are read, and never end up in the file before', () => {
    const text = [
      add('diff --git a/long.txt b/long.txt', 'b/long.txt', 'one'),
      add(
        String.raw`diff --git "a/\320\264 1/\360\237\230\200.md" "b/\320\264 1/\360\237\230\200.md"`,
        String.raw`"b/\320\264 1/\360\237\230\200.md"`,
        'two',
      ),
      add(String.raw`diff --git "a/say \"hi\"\t.md" "b/say \"hi\"\t.md"`, String.raw`"b/say \"hi\"\t.md"`, 'three'),
      // A quoted binary has only its header line.
      String.raw`diff --git "a/\303\234.png" "b/\303\234.png"` + '\nBinary files differ',
      add('diff --git a/файл № 1.md b/файл № 1.md', 'b/файл № 1.md\t', 'four'),
    ].join('\n');
    expect(parseUnified(text).map((f) => [f.path, f.add])).toEqual([
      ['long.txt', 1],
      ['д 1/😀.md', 1],
      ['say "hi"\t.md', 1],
      ['Ü.png', 0],
      ['файл № 1.md', 1],
    ]);
  });
});

describe('highlighting and markdown', () => {
  it('colours keywords, strings, comments, numbers and calls', () => {
    const toks = highlightLine('const x = load("a", 42); // note', 'ts');
    expect(toks).toContainEqual({ k: 'kw', s: 'const' });
    expect(toks).toContainEqual({ k: 'fn', s: 'load' });
    expect(toks).toContainEqual({ k: 'str', s: '"a"' });
    expect(toks).toContainEqual({ k: 'num', s: '42' });
    expect(toks).toContainEqual({ k: 'com', s: '// note' });
    expect(toks.map((t) => t.s).join('')).toBe('const x = load("a", 42); // note');
    expect(highlightLine('echo hi # c', 'sh').at(-1)).toEqual({ k: 'com', s: '# c' });
    expect(highlightLine('color: #fff;', 'css').some((t) => t.k === 'com')).toBe(false);
    expect(langOf('src/App.TSX')).toBe('tsx');
    expect(langOf('images/Dockerfile')).toBe('dockerfile');
  });

  it('parses blocks', () => {
    const md = [
      '# Title',
      '',
      'Some **bold** text',
      'next line',
      '',
      '- one',
      '- [x] two',
      '',
      '1. first',
      '2. second',
      '',
      '```ts',
      'const a = 1;',
      '```',
      '',
      '> quoted',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '---',
    ].join('\n');
    expect(parseMarkdown(md)).toEqual([
      { t: 'h', level: 1, text: 'Title' },
      { t: 'p', text: 'Some **bold** text\nnext line' },
      { t: 'list', ordered: false, start: 1, items: ['one', '[x] two'] },
      { t: 'list', ordered: true, start: 1, items: ['first', 'second'] },
      { t: 'code', lang: 'ts', text: 'const a = 1;' },
      { t: 'quote', blocks: [{ t: 'p', text: 'quoted' }] },
      { t: 'table', head: ['a', 'b'], rows: [['1', '2']] },
      { t: 'hr' },
    ]);
  });

  it('inline tokens; unsafe links stay text', () => {
    expect(parseInline('a `x` **b** *c* [d](https://e.dev) see https://f.dev/x.')).toEqual([
      { t: 'text', text: 'a ' },
      { t: 'code', text: 'x' },
      { t: 'text', text: ' ' },
      { t: 'strong', children: [{ t: 'text', text: 'b' }] },
      { t: 'text', text: ' ' },
      { t: 'em', children: [{ t: 'text', text: 'c' }] },
      { t: 'text', text: ' ' },
      { t: 'link', href: 'https://e.dev', children: [{ t: 'text', text: 'd' }] },
      { t: 'text', text: ' see ' },
      { t: 'link', href: 'https://f.dev/x', children: [{ t: 'text', text: 'https://f.dev/x' }] },
      { t: 'text', text: '.' },
    ]);
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ t: 'text', text: 'x)' }]);
    expect(safeHref('data:text/html,hi')).toBeNull();
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c');
    // Pages of this app (task VM-200), never another host.
    expect(safeHref('/inbox?item=X')).toBe('/inbox?item=X');
    expect(safeHref('//evil.example/x')).toBeNull();
    expect(safeHref('/\\evil.example/x')).toBeNull();
    expect(safeHref('inbox')).toBeNull();
    expect(parseInline('snake_case_name')).toEqual([{ t: 'text', text: 'snake_case_name' }]);
  });
});

describe('transcript loader', () => {
  const page = (items: { seq: number; events?: TranscriptItem['events']; line?: string }[], last: number) => ({
    items: items.map((i) =>
      i.line !== undefined ? { seq: i.seq, at: AT, line: i.line } : { seq: i.seq, at: AT, events: i.events! },
    ),
    last_seq: last,
    next_after_seq: null,
  });

  it('loads pages, then appends live batches that continue the seqs and refetches after a gap', async () => {
    const calls: string[] = [];
    let stored = 3;
    const fetchPage: FetchPage = async (q) => {
      calls.push(`${q.format}:${q.after_seq}`);
      if (q.format === 'raw') return page([], stored);
      const all = [
        { seq: 1, events: [{ kind: 'text', text: 'a' }] },
        { seq: 3, events: [{ kind: 'text', text: 'b' }] },
        { seq: 6, events: [{ kind: 'text', text: 'late' }] },
      ];
      return page(
        all.filter((e) => e.seq > q.after_seq && e.seq <= stored),
        stored,
      );
    };
    let changes = 0;
    const loader = new TranscriptLoader(fetchPage, () => changes++, { raw: false });
    await loader.start();
    expect(loader.snapshot().items.map((i) => i.seq)).toEqual([1, 3]);
    expect(loader.snapshot().loading).toBe(false);
    loader.live([
      { seq: 3, at: AT, events: [{ kind: 'text', text: 'b' }] },
      { seq: 4, at: AT, events: [] },
      { seq: 5, at: AT, events: [{ kind: 'text', text: 'c' }] },
    ]);
    expect(loader.snapshot().items.map((i) => i.seq)).toEqual([1, 3, 5]);
    stored = 7;
    loader.live([{ seq: 7, at: AT, events: [{ kind: 'text', text: 'd' }] }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(['normalized:0', 'normalized:5']);
    expect(loader.snapshot().items.map((i) => i.seq)).toEqual([1, 3, 5, 6]);
    expect(changes).toBeGreaterThan(2);
    loader.stop();
  });

  it('folds raw pages into facts', async () => {
    const lines = claudeFixture().lines;
    const fetchPage: FetchPage = async (q) =>
      q.format === 'raw'
        ? page(
            lines.filter((l) => l.seq > q.after_seq),
            lines.length,
          )
        : page(
            claudeFixture().items.map((i) => ({ seq: i.seq, events: i.events })),
            lines.length,
          );
    const loader = new TranscriptLoader(fetchPage, () => {});
    await loader.start();
    const snap = loader.snapshot();
    expect(snap.facts.results.size).toBe(1);
    expect(snap.facts.lastSeq).toBe(lines.length);
    expect(buildBlocks(snap.items, snap.facts).find((b) => b.type === 'tool')).toHaveProperty('result');
    loader.stop();
  });

  it('a failed read keeps the error until Retry reads again (VM-2091)', async () => {
    let fail = true;
    const fetchPage: FetchPage = async () => {
      if (fail) throw new Error('Permission denied.');
      return page([{ seq: 1, events: [{ kind: 'text', text: 'a' }] }], 1);
    };
    const loader = new TranscriptLoader(fetchPage, () => {}, { raw: false });
    await loader.start();
    expect(loader.snapshot()).toMatchObject({ loading: false, items: [] });
    expect(String(loader.snapshot().error)).toContain('Permission denied');
    fail = false;
    const again = loader.snapshot().retry();
    expect(loader.snapshot()).toMatchObject({ loading: true, error: null });
    await again;
    expect(loader.snapshot()).toMatchObject({ loading: false, error: null });
    expect(loader.snapshot().items.map((i) => i.seq)).toEqual([1]);
    loader.stop();
  });
});

describe('context compaction (task VM-77)', () => {
  const usage = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
    kind: 'usage',
    model: 'm',
    usage: { input, output, cache_read: cacheRead, cache_write: cacheWrite, requests: 1 },
  });
  const at = (n: number) => `2026-11-30T10:00:${String(n).padStart(2, '0')}Z`;
  const items = (...evs: Record<string, unknown>[][]): TranscriptItem[] =>
    evs.map((events, i) => ({ seq: i + 1, at: at(i), events }) as unknown as TranscriptItem);

  it('replaces the compacting marker with a divider carrying trigger, size before and the next prompt size', () => {
    const blocks = buildBlocks(
      items(
        [usage(10, 0, 140_000, 9_000)],
        [{ kind: 'compacting' }],
        [{ kind: 'compaction', trigger: 'auto', preTokens: 149_210 }],
        [{ kind: 'text', text: 'go on' }, usage(4, 0, 12_300, 50)],
      ),
    );
    expect(blocks.map((b) => b.type)).toEqual(['usage', 'compaction', 'message', 'usage']);
    expect(blocks[1]).toMatchObject({ trigger: 'auto', preTokens: 149_210, postTokens: 12_304 });
    expect(compactionsOf(blocks)).toEqual({ count: 1, pendingSince: null });
  });

  it('shows a running compaction, fails it on an error result, drops it on a plain success', () => {
    const running = buildBlocks(items([{ kind: 'compacting' }]));
    expect(withCompactionState(running, true)).toMatchObject([{ type: 'compacting', failed: false }]);
    expect(compactionsOf(running).pendingSince).toBe(at(0));
    const failed = withCompactionState(
      buildBlocks(items([{ kind: 'compacting' }], [{ kind: 'result', ok: false }])),
      true,
    );
    expect(failed.map((b) => [b.type, b.type === 'compacting' ? b.failed : null])).toEqual([
      ['compacting', true],
      ['result', null],
    ]);
    expect(compactionsOf(failed).pendingSince).toBeNull();
    const nothing = withCompactionState(
      buildBlocks(items([{ kind: 'compacting' }], [{ kind: 'result', ok: true }])),
      true,
    );
    expect(nothing.map((b) => b.type)).toEqual(['result']);
  });

  it("treats the owner's /compact with nothing after it as running while the session is live", () => {
    const owner = {
      type: 'owner',
      key: 'o1',
      seq: 1,
      at: at(1),
      action: 'message',
      text: '/compact',
      by: null,
    } as Block;
    expect(withCompactionState([owner], true).map((b) => b.type)).toEqual(['owner', 'compacting']);
    expect(withCompactionState([owner], false).map((b) => b.type)).toEqual(['owner']);
    const done = {
      type: 'compaction',
      key: 'c',
      seq: 2,
      at: at(2),
      trigger: 'manual',
      preTokens: 1,
      postTokens: null,
    } as Block;
    expect(withCompactionState([owner, done], true).map((b) => b.type)).toEqual(['owner', 'compaction']);
  });
});

describe('session commands (task VM-80)', () => {
  it("keeps the session event's slash commands; the latest listing wins", () => {
    const items: TranscriptItem[] = [
      { seq: 1, at: AT, events: [{ kind: 'session', sessionId: 's1', commands: ['review', 'design'] }] },
      { seq: 2, at: AT, events: [{ kind: 'text', text: 'hi' }] },
      { seq: 3, at: AT, events: [{ kind: 'session', sessionId: 's1', commands: ['review', 7, ''] }] },
      { seq: 4, at: AT, events: [{ kind: 'session', sessionId: 's1' }] },
    ] as TranscriptItem[];
    const blocks = buildBlocks(items);
    expect(sessionCommandsOf(blocks)).toEqual(['review']);
    expect(sessionCommandsOf(buildBlocks(items.slice(0, 2)))).toEqual(['review', 'design']);
    expect(sessionCommandsOf([])).toEqual([]);
  });
});

describe('background tasks and wake-ups inline (task VM-242)', () => {
  it('a Monitor (VM-387): events add nothing; its expiry, named by task id, shows with the start’s description', () => {
    const items: TranscriptItem[] = [
      {
        seq: 1,
        at: AT,
        events: [
          { kind: 'tool', name: 'Monitor', input: { command: 'tail -f app.log', description: 'app errors' } },
          {
            kind: 'background_task',
            id: 'toolu_m',
            status: 'started',
            tool: 'Monitor',
            description: 'app errors',
            command: 'tail -f app.log',
          },
        ],
      },
      { seq: 2, at: AT, events: [{ kind: 'background_task', id: 'toolu_m', status: 'running', taskId: 'bw1' }] },
      {
        seq: 3,
        at: AT,
        events: [{ kind: 'background_task', id: 'bw1', status: 'running', taskId: 'bw1', summary: 'Monitor event' }],
      },
      {
        seq: 4,
        at: AT,
        events: [
          {
            kind: 'background_task',
            id: 'bw1',
            status: 'completed',
            taskId: 'bw1',
            summary: '[Monitor expired after 30m]',
          },
        ],
      },
    ];
    const blocks = buildBlocks(items);
    expect(types(blocks)).toEqual(['tool', 'background']);
    expect(blocks[1]).toMatchObject({
      status: 'completed',
      description: 'app errors',
      command: 'tail -f app.log',
      summary: '[Monitor expired after 30m]',
    });
  });

  it('a completion shows where it arrived, with the start’s description and command; a wake-up and its cancel', () => {
    const items: TranscriptItem[] = [
      {
        seq: 1,
        at: AT,
        events: [
          { kind: 'tool', name: 'Bash', input: { command: 'scripts/gate.sh', run_in_background: true } },
          {
            kind: 'background_task',
            id: 'toolu_1',
            status: 'started',
            tool: 'Bash',
            description: 'Run the gate',
            command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
          },
        ],
      },
      { seq: 2, at: AT, events: [{ kind: 'background_task', id: 'toolu_1', status: 'running', taskId: 'bzr7' }] },
      { seq: 3, at: AT, events: [{ kind: 'wakeup_scheduled', delaySeconds: 1500, reason: 'check the gate' }] },
      { seq: 4, at: AT, events: [{ kind: 'result', ok: true }] },
      {
        seq: 5,
        at: AT,
        events: [{ kind: 'background_task', id: 'toolu_1', status: 'failed', exitCode: 1, summary: 'gate failed' }],
      },
      { seq: 6, at: AT, events: [{ kind: 'wakeup_scheduled', delaySeconds: null }] },
    ];
    const blocks = buildBlocks(items);
    // Starting and running add nothing beyond the tool row; the completion and the wake-ups do.
    expect(types(blocks)).toEqual(['tool', 'wakeup', 'result', 'background', 'wakeup']);
    expect(blocks[3]).toMatchObject({
      type: 'background',
      seq: 5,
      status: 'failed',
      description: 'Run the gate',
      command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
      exitCode: 1,
      summary: 'gate failed',
    });
    expect(blocks[1]).toMatchObject({ type: 'wakeup', delaySeconds: 1500, reason: 'check the gate' });
    expect(blocks[4]).toMatchObject({ type: 'wakeup', delaySeconds: null, reason: '' });
  });
});

describe('a resume the provider could not find (task VM-252)', () => {
  it('becomes a note; its failed result is not shown as a failed turn; other errors stay errors', () => {
    const items: TranscriptItem[] = [
      {
        seq: 1,
        at: AT,
        events: [
          { kind: 'error', message: 'No conversation found with session ID: 6972dedd', reason: 'resume_not_found' },
          { kind: 'result', ok: false },
        ],
      },
      {
        seq: 2,
        at: AT,
        events: [
          { kind: 'error', message: 'Tool crashed' },
          { kind: 'result', ok: false },
        ],
      },
    ];
    const blocks = buildBlocks(items);
    expect(types(blocks)).toEqual(['error', 'error', 'result']);
    expect(blocks[0]).toMatchObject({ type: 'error', resumeLost: true });
    expect(blocks[1]).not.toHaveProperty('resumeLost');
    expect(blocks[2]).toMatchObject({ type: 'result', ok: false });
  });
});
