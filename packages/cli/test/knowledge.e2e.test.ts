// CLI e2e (task 196): memory add/search/set/rm/export, state, prompt ls/show/edit/revert and search against a real
// test master.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeEach(async () => {
  // Facts age against the real clock (VM-1764): entries are stamped now, not on the fixed test date.
  m = await startTestMaster({ clockStart: Date.now() });
  await vibem(['project', 'new', 'Know Proj']);
});
afterEach(async () => {
  await m.close();
});

async function vibem(
  argv: string[],
  opts: { stdin?: string; env?: Record<string, string>; files?: Record<string, string> } = {},
) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...opts.env },
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

async function newTask(project: string, title: string): Promise<string> {
  const res = await fetch(`${m.url}/api/v1/projects/${project}/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  return ((await res.json()) as { key: string }).key;
}

const P = { env: { VIBEM_PROJECT: 'know-proj' } };
const parse = <T>(out: string[]) => JSON.parse(out.join('\n')) as T;
const idOf = (out: string[]) => /^added ([0-9A-Z]{26}) /.exec(out[0] ?? '')?.[1] as string;

describe('vibem memory', () => {
  it('show prints an entry in full, --json and --field work; ls lists like search without a query (VM-1422)', async () => {
    // A project of its own: the other tests count the entries of know-proj.
    await vibem(['project', 'new', 'Mem Show']);
    const S = { env: { VIBEM_PROJECT: 'mem-show' } };
    const key = await newTask('mem-show', 'Show me');
    const a = await vibem(
      ['memory', 'add', '-k', 'decision', 'Keep the queue in SQLite', '-b', '-', '--tag', 'queue', '--task', key],
      { ...S, stdin: 'Line one.\nLine two.\n' },
    );
    const id = idOf(a.out);
    const show = await vibem(['memory', 'show', id]);
    expect(show.code).toBe(0);
    expect(show.out).toEqual([
      `${id}  decision`,
      'title: Keep the queue in SQLite',
      'tags: #queue',
      expect.stringMatching(/^tasks: [0-9A-Z]{26}$/),
      'source: owner',
      expect.stringMatching(/^created: \d{4}-/),
      '',
      'Line one.',
      'Line two.',
    ]);
    expect(parse<{ id: string; body: string }>((await vibem(['memory', 'show', id, '--json'])).out)).toMatchObject({
      id,
      body: expect.stringContaining('Line one.\nLine two.'),
    });
    expect((await vibem(['memory', 'show', id, '--field', 'kind'])).out).toEqual(['decision']);
    const missing = await vibem(['memory', 'show', '01ARZ3NDEKTSV4RRFFQ69G5FAV']);
    expect(missing.code).not.toBe(0);
    const ls = await vibem(['memory', 'ls', '--tag', 'queue'], S);
    expect(ls.out).toEqual([expect.stringContaining(id)]);
    expect((await vibem(['memory', 'list', '--kind', 'decision'], S)).out).toEqual([expect.stringContaining(id)]);
  });

  it('a new decision prints the similar current decisions; --supersedes (repeatable) retires them (VM-1765)', async () => {
    await vibem(['project', 'new', 'Mem Similar']);
    const S = { env: { VIBEM_PROJECT: 'mem-similar' } };
    const add = async (...argv: string[]) => vibem(['memory', 'add', ...argv], S);
    const a = idOf((await add('-k', 'decision', 'Test runs exclusive: threshold 15')).out);
    const b = idOf((await add('-k', 'decision', 'Test runs every 2 h')).out);
    const c = idOf((await add('-k', 'decision', 'Dark mode default')).out);
    const draft = await vibem(['memory', 'similar', 'Test runs beside dev'], S);
    expect(draft.code).toBe(0);
    expect(draft.out.map((l) => l.slice(0, 26)).sort()).toEqual([a, b].sort());
    const res = await add('-k', 'decision', 'Test runs beside dev, no threshold');
    expect(res.code).toBe(0);
    expect(res.out[1]).toMatch(
      /^similar current decisions — does the new one supersede any\? vibem memory supersede [0-9A-Z]{26} <id>…$/,
    );
    expect(res.out[2]).toMatch(new RegExp(`^  ${a}  Test runs exclusive: threshold 15  owner  `));
    expect(res.out.slice(2).some((l) => l.includes(b))).toBe(true);
    expect(res.out.some((l) => l.includes(c))).toBe(false);
    // --json carries them too (the contract's additive `similar`).
    const json = parse<{ id: string; similar: { id: string }[] }>(
      (await add('-k', 'decision', 'Test runs on two nodes', '--json')).out,
    );
    expect(json.similar.length).toBeGreaterThanOrEqual(2);
    // Choosing: --supersedes, repeatable and comma-separated.
    const d = await add('-k', 'decision', 'Test runs beside dev for good', '--supersedes', a, '--supersedes', `${b}`);
    const id = idOf(d.out);
    const old = parse<{ superseded_by: string | null }>((await vibem(['memory', 'show', a, '--json'])).out);
    expect(old.superseded_by).toBe(id);
    expect(
      parse<{ superseded_by: string | null }>((await vibem(['memory', 'show', b, '--json'])).out).superseded_by,
    ).toBe(id);
    expect(d.out.slice(1).some((l) => l.includes(a) || l.includes(b))).toBe(false);
    // After the fact, as a run (VM-1938): vibem memory supersede <new> <old>…
    const e = idOf((await add('-k', 'decision', 'Test runs exclusive on Sundays')).out);
    const f = idOf((await add('-k', 'decision', 'Test runs beside dev on Sundays')).out);
    const sup = await vibem(['memory', 'supersede', f, e], S);
    expect(sup.code).toBe(0);
    expect(sup.out).toEqual([expect.stringMatching(new RegExp(`^${e}  decision  .*superseded by ${f}`))]);
    // A fact gets no similar list.
    expect((await add('-k', 'fact', 'Test runs take 12 minutes')).out).toHaveLength(1);
  });

  it('prune lists first, --dry-run deletes nothing, the real one deletes (VM-1926)', async () => {
    await vibem(['project', 'new', 'Mem Prune']);
    const S = { env: { VIBEM_PROJECT: 'mem-prune' } };
    const a = idOf((await vibem(['memory', 'add', '-k', 'note', 'old note'], S)).out);
    const b = idOf((await vibem(['memory', 'add', '-k', 'note', 'newer note', '--supersedes', a], S)).out);
    idOf((await vibem(['memory', 'add', '-k', 'fact', 'a fact'], S)).out);
    expect((await vibem(['memory', 'prune'], S)).code).toBe(2);
    const dry = await vibem(['memory', 'prune', '-k', 'note', '--stale', '--dry-run'], S);
    expect(dry.code).toBe(0);
    expect(dry.out).toEqual([
      expect.stringMatching(new RegExp(`^${a}  note  old note  retired  `)),
      'would delete 1 (dry run)',
    ]);
    const json = parse<{ dry_run: boolean; count: number }>(
      (await vibem(['memory', 'prune', '-k', 'note', '--dry-run', '--json'], S)).out,
    );
    expect(json).toMatchObject({ dry_run: true, count: 2 });
    expect((await vibem(['memory', 'prune', '-k', 'note', '--older-than', '30'], S)).out).toEqual([
      'nothing to delete',
    ]);
    const real = await vibem(['memory', 'prune', '-k', 'note', '--stale'], S);
    expect(real.code).toBe(0);
    expect(real.err[0]).toBe('deleting 1 entry:');
    expect(real.out).toEqual(['deleted 1']);
    expect((await vibem(['memory', 'show', a])).code).not.toBe(0);
    expect((await vibem(['memory', 'show', b])).code).toBe(0);
  });

  it('add, search (query, kind, tag, superseded, list flags), set, rm', async () => {
    const key = await newTask('know-proj', 'Storage');
    const a = await vibem(
      [
        'memory',
        'add',
        '--kind',
        'decision',
        'Use SQLite for storage',
        '-b',
        '-',
        '--tag',
        'db',
        '--tag',
        'Storage',
        '--task',
        key,
      ],
      { ...P, stdin: 'Embedded, no server.\n' },
    );
    expect(a.code).toBe(0);
    expect(a.out[0]).toMatch(
      /^added [0-9A-Z]{26} {2}decision {2}Use SQLite for storage {2}#db #storage {2}owner {2}\d{4}-/,
    );
    const first = idOf(a.out);
    const b = await vibem(['memory', 'add', '-k', 'fact', 'Node 22 is required', '-p', 'know-proj', '--json']);
    expect(parse<{ kind: string; tags: string[] }>(b.out)).toMatchObject({ kind: 'fact', tags: [] });

    const search = await vibem(['memory', 'search', 'sqlite'], P);
    expect(search.out).toHaveLength(1);
    expect(search.out[0]).toContain(first);
    const withBody = await vibem(['memory', 'search', 'embedded', '--body'], P);
    expect(withBody.out.join('\n').split('\n')).toEqual([expect.stringContaining(first), '  Embedded, no server.']);
    expect((await vibem(['memory', 'search', '--kind', 'fact'], P)).out).toEqual([
      expect.stringMatching(/ {2}fact {2}Node 22 is required {2}owner {2}/),
    ]);
    expect((await vibem(['memory', 'search', '--tag', 'storage'], P)).out).toHaveLength(1);
    const page = await vibem(['memory', 'search', '-n', '1'], P);
    expect(page.out).toHaveLength(1);
    expect(page.err[0]).toMatch(/^more: --cursor/);
    const all = parse<{ items: unknown[] }>((await vibem(['memory', 'search', '-n', '1', '--all', '--json'], P)).out);
    expect(all.items).toHaveLength(2);
    expect((await vibem(['memory', 'search', '--fields', 'kind,title', '--filter', 'kind=fact'], P)).out).toEqual([
      'fact  Node 22 is required',
    ]);

    // Supersede: the old entry is hidden unless --superseded.
    const c = await vibem(['memory', 'add', '-k', 'decision', 'Use Postgres for storage', '--supersedes', first], P);
    expect(c.code).toBe(0);
    expect((await vibem(['memory', 'search', 'storage'], P)).out).toHaveLength(1);
    const sup = await vibem(['memory', 'search', 'storage', '--superseded'], P);
    expect(sup.out.some((l) => l.includes(`superseded by ${idOf(c.out)}`))).toBe(true);

    const set = await vibem(['memory', 'set', first, '--superseded-by', 'none', '--title', 'Use SQLite (revisited)']);
    expect(set.code).toBe(0);
    expect(set.out[0]).toMatch(/Use SQLite \(revisited\)/);
    expect(set.out[0]).not.toMatch(/superseded/);
    expect((await vibem(['memory', 'set', first, '--no-tags', '--json'])).out.join('')).toMatch(/"tags": \[\]/);
    expect((await vibem(['memory', 'set', first])).code).toBe(2);
    const stale = await vibem(['memory', 'set', first, '--title', 'x', '--if-version', '1']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict/);
    expect((await vibem(['memory', 'rm', first])).out).toEqual([`deleted ${first}`]);
    expect((await vibem(['memory', 'rm', first])).code).toBe(1);
  });

  it('stale decisions (VM-1595): ls shows current ones, --all and --stale add them; set --current/--stale, add --until', async () => {
    await vibem(['project', 'new', 'Mem Stale']);
    const S = { env: { VIBEM_PROJECT: 'mem-stale' } };
    const key = await newTask('mem-stale', 'Ship it');
    const old = idOf((await vibem(['memory', 'add', '-k', 'decision', 'Ship on Fridays', '--task', key], S)).out);
    const cur = idOf((await vibem(['memory', 'add', '-k', 'decision', 'Ship with tests'], S)).out);
    const tmp = idOf(
      (await vibem(['memory', 'add', '-k', 'decision', 'Release v0.5.0 re-tagged', '--until', '2020-01-01'], S)).out,
    );
    expect((await vibem(['task', 'cancel', key, '-m', 'not needed'], S)).code).toBe(0);
    const ids = (out: string[]) => out.map((l) => l.split(/\s+/)[0]);
    expect(ids((await vibem(['memory', 'ls', '--kind', 'decision'], S)).out)).toEqual([cur]);
    const all = await vibem(['memory', 'ls', '--kind', 'decision', '--all'], S);
    expect(ids(all.out).sort()).toEqual([old, cur, tmp].sort());
    expect(all.out.find((l) => l.startsWith(old))).toContain(`stale: linked tasks finished: ${key} cancelled`);
    expect(all.out.find((l) => l.startsWith(tmp))).toContain('stale: expired 2020-01-01T23:59:59.999Z');
    expect(ids((await vibem(['memory', 'ls', '--retired'], S)).out).sort()).toEqual([old, tmp].sort());
    // Search still finds a stale entry; un-stale keeps it current, --stale marks one by hand.
    expect(ids((await vibem(['memory', 'search', 'fridays'], S)).out)).toEqual([old]);
    expect((await vibem(['memory', 'set', old, '--current'])).out[0]).not.toMatch(/stale/);
    expect((await vibem(['memory', 'show', old])).out).toContain('keep: never goes stale by itself');
    expect((await vibem(['memory', 'set', cur, '--stale'])).out[0]).toContain('stale: marked stale by hand');
    expect(ids((await vibem(['memory', 'ls', '--kind', 'decision'], S)).out)).toEqual([old]);
    expect((await vibem(['memory', 'set', cur, '--stale', '--current'])).code).toBe(2);
  });

  it('usage errors: missing --kind, title or project', async () => {
    expect((await vibem(['memory', 'add', 'x'], P)).code).toBe(2);
    expect((await vibem(['memory', 'add', '--kind', 'note'], P)).code).toBe(2);
    expect((await vibem(['memory', 'search', 'x'])).code).toBe(2);
    const bad = await vibem(['memory', 'add', '--kind', 'gossip', 'x'], P);
    expect(bad.code).toBe(1);
    expect(bad.err[0]).toMatch(/validation_failed/);
  });

  it('export: 409 when the workspace repo has no remote in the git provider', async () => {
    m.db.repos.projects.create({ slug: 'no-remote', name: 'No Remote' });
    const res = await vibem(['memory', 'export', '-p', 'no-remote']);
    expect(res.code).toBe(1);
    expect(res.err[0]).toMatch(/^error: \w+: /);
    expect(res.err[0]).toMatch(/conflict|remote|workspace/i);
  });
});

describe('vibem state', () => {
  it('prints, sets from stdin and from a file', async () => {
    expect((await vibem(['state'], P)).out).toEqual(['(no state yet)']);
    const set = await vibem(['state', '--set', '-'], { ...P, stdin: 'Phase 1: storage.\nNext: sync.\n' });
    expect(set.code).toBe(0);
    expect(set.out[0]).toMatch(/^state updated \d{4}-/);
    expect((await vibem(['state'], P)).out).toEqual(['Phase 1: storage.', 'Next: sync.']);
    expect(
      (await vibem(['state', '--set', '/tmp/state.md'], { ...P, files: { '/tmp/state.md': 'Phase 2.\n' } })).code,
    ).toBe(0);
    const json = parse<{ body: string; updated_at: string }>((await vibem(['state', '--json'], P)).out);
    expect(json.body).toBe('Phase 2.');
    const { version } = parse<{ version: number }>((await vibem(['state', '--json'], P)).out);
    const guarded = ['state', '--set', '-', '--if-version', String(version)];
    expect((await vibem(guarded, { ...P, stdin: 'Phase 3.' })).code).toBe(0);
    expect((await vibem(guarded, { ...P, stdin: 'Phase 3 too.' })).code).not.toBe(0);
    expect((await vibem(['state'], P)).out).toEqual(['Phase 3.']);
    expect((await vibem(['state', '--set', '-'], { ...P, stdin: '' })).code).toBe(2);
    expect((await vibem(['state', '--set', '/tmp/missing.md'], P)).code).toBe(1);
    expect((await vibem(['state'])).code).toBe(2);
  });
});

describe('vibem prompt preview (task 142)', () => {
  it('prints the assembled harness, or its blocks with tokens and option sources', async () => {
    const text = await vibem(['prompt', 'preview', '--global', '--mode', 'merge']);
    expect(text.code, text.err.join('\n')).toBe(0);
    expect(text.out[0]).toBe('# Merge run');
    await vibem(['config', 'set', 'prompt_builder.test.focus', '["checkout"]', '-p', 'know-proj']);
    const blocks = await vibem(['prompt', 'preview', '-m', 'test', '--blocks', '-p', 'know-proj']);
    expect(blocks.code, blocks.err.join('\n')).toBe(0);
    expect(blocks.out[0]).toMatch(/^test harness {2}~\d+ tokens {2}base: built-in blocks$/);
    expect(blocks.out).toContainEqual(
      expect.stringMatching(/^focus {2}~\d+ {2}prompt_builder\.test\.focus \(project\)$/),
    );
    expect((await vibem(['prompt', 'preview', '-m', 'chat', '-p', 'know-proj'])).code).toBe(2);
  });
});

describe('vibem prompt', () => {
  it('ls, show (fallback, --version, --history), edit (-f file|-, --agent-editable), revert; project and --global', async () => {
    const globals = await vibem(['prompt', 'ls', '--global']);
    expect(globals.out.map((l) => l.split('  ')[0])).toEqual([
      'chat',
      'controller',
      'design',
      'dev',
      'merge',
      'research',
      'test',
    ]);
    expect(globals.out[0]).toMatch(/^chat {2}v1 {2}global {2}updated /);
    // A project without own prompts lists the inherited global ones (task 303).
    expect((await vibem(['prompt', 'ls'], P)).out.map((l) => l.split('  ').slice(0, 3).join(' '))).toEqual([
      'chat v1 global',
      'controller v1 global',
      'design v1 global',
      'dev v1 global',
      'merge v1 global',
      'research v1 global',
      'test v1 global',
    ]);

    // A project prompt falls back to the global one.
    const fallback = await vibem(['prompt', 'show', 'dev'], P);
    expect(fallback.out[0]).toMatch(/^dev {2}v1 {2}global/);
    expect(fallback.out.length).toBeGreaterThan(1);

    const created = await vibem(['prompt', 'edit', 'review', '-f', '-'], { ...P, stdin: 'Review carefully.\n' });
    expect(created.code).toBe(0);
    expect(created.out[0]).toMatch(/^review {2}v1 {2}project {2}updated /);
    expect(
      (await vibem(['prompt', 'edit', 'review', '-f', 'p.md'], { ...P, files: { 'p.md': 'Review twice.\n' } })).out[0],
    ).toMatch(/^review {2}v2 /);
    const flag = await vibem(['prompt', 'edit', 'review', '--agent-editable', 'true'], P);
    expect(flag.out[0]).toMatch(/^review {2}v2 {2}project {2}agent-editable /);
    const own = await vibem(['prompt', 'ls'], P);
    expect(own.out).toHaveLength(8);
    expect(own.out).toContainEqual(expect.stringMatching(/^review {2}v2 {2}project {2}agent-editable/));

    expect((await vibem(['prompt', 'show', 'review'], P)).out.slice(1)).toEqual(['Review twice.', '']);
    expect((await vibem(['prompt', 'show', 'review', '--version', '1'], P)).out.slice(1)).toEqual([
      'Review carefully.',
      '',
    ]);
    const history = await vibem(['prompt', 'show', 'review', '--history'], P);
    expect(history.out.slice(1)).toEqual([
      expect.stringMatching(/^v2 {2}owner {2}\S+ {2}\+1 -1$/),
      expect.stringMatching(/^v1 {2}owner {2}\S+$/),
    ]);
    const versions = parse<{ versions: { version: number; diff: string }[] }>(
      (await vibem(['prompt', 'show', 'review', '--history', '--json'], P)).out,
    ).versions;
    expect(versions.map((v) => v.version)).toEqual([2, 1]);

    const stale = await vibem(['prompt', 'revert', 'review', '1', '--if-version', '1'], P);
    expect(stale.code).toBe(1);
    const reverted = await vibem(['prompt', 'revert', 'review', '1'], P);
    expect(reverted.out[0]).toMatch(/^reverted review {2}v3 /);
    expect((await vibem(['prompt', 'show', 'review'], P)).out[1]).toBe('Review carefully.');

    // Global prompts.
    expect(
      (await vibem(['prompt', 'edit', 'dev', '--global', '-f', '-'], { stdin: 'Global dev prompt.\n' })).out[0],
    ).toMatch(/^dev {2}v2 {2}global /);
    expect((await vibem(['prompt', 'show', 'dev', '--global'])).out[1]).toBe('Global dev prompt.');
    expect((await vibem(['prompt', 'revert', 'dev', '1', '--global'])).out[0]).toMatch(/^reverted dev {2}v3 {2}global/);
    const notEditable = await vibem(['prompt', 'edit', 'dev', '--global', '--agent-editable', 'true']);
    expect(notEditable.code).toBe(1);

    // Usage errors.
    expect((await vibem(['prompt', 'edit', 'review'], P)).code).toBe(2);
    expect((await vibem(['prompt', 'edit', 'review', '--agent-editable', 'maybe'], P)).code).toBe(2);
    expect((await vibem(['prompt', 'edit', 'review', '-f', '-'], { ...P, stdin: ' \n' })).code).toBe(2);
    expect((await vibem(['prompt', 'revert', 'review', 'latest'], P)).code).toBe(2);
    expect((await vibem(['prompt', 'show', 'review', '--version', '0'], P)).code).toBe(2);
    expect((await vibem(['prompt', 'show'], P)).code).toBe(2);
    expect((await vibem(['prompt', 'show', 'nope'], P)).code).toBe(1);
  });

  it('rm deletes a project override; ls then shows the global prompt with scope global (task VM-151)', async () => {
    await vibem(['project', 'new', 'Rm Proj']);
    const R = { env: { VIBEM_PROJECT: 'rm-proj' } };
    await vibem(['prompt', 'edit', 'controller', '-f', '-'], { ...R, stdin: 'Own controller.\n' });
    expect((await vibem(['prompt', 'ls'], R)).out).toContainEqual(
      expect.stringMatching(/^controller {2}v1 {2}project/),
    );
    const rm = await vibem(['prompt', 'rm', 'controller'], R);
    expect(rm.code).toBe(0);
    expect(rm.out[0]).toMatch(/^deleted controller \(project, was v1;/);
    expect(rm.out[1]).toMatch(/^now follows controller {2}v\d+ {2}global/);
    expect((await vibem(['prompt', 'ls'], R)).out).toContainEqual(
      expect.stringMatching(/^controller {2}v\d+ {2}global/),
    );
    expect((await vibem(['prompt', 'show', 'controller'], R)).out[1]).not.toBe('Own controller.');
    // Nothing left to delete; a project-only prompt leaves none in effect.
    expect((await vibem(['prompt', 'rm', 'controller'], R)).code).toBe(1);
    await vibem(['prompt', 'edit', 'notes', '-f', '-'], { ...R, stdin: 'Notes.\n' });
    const json = parse<{ deleted: { name: string; versions: unknown[] }; effective: null }>(
      (await vibem(['prompt', 'rm', 'notes', '--json'], R)).out,
    );
    expect(json).toMatchObject({ deleted: { name: 'notes' }, effective: null });
    expect(json.deleted.versions).toHaveLength(1);
    expect((await vibem(['prompt', 'rm'], R)).code).toBe(2);
  });
});

describe('vibem rules (VM-1735)', () => {
  it('set (common, --mode, --global), show both layers, history, revert, clear; runs get them', async () => {
    expect((await vibem(['rules', 'set', '--global', '-f', '-'], { stdin: 'Global rule.\n' })).out[0]).toMatch(
      /^rules {2}v1 {2}global/,
    );
    expect((await vibem(['rules', 'set', '-f', '-'], { ...P, stdin: 'Project rule.\n' })).code).toBe(0);
    expect(
      (await vibem(['rules', 'set', '--mode', 'test', '-f', 't.md'], { ...P, files: { 't.md': 'Test rule.\n' } }))
        .out[0],
    ).toMatch(/^rules\.test {2}v1 {2}project/);
    expect((await vibem(['rules', 'set', '-m', 'test', '-f', '-'], { ...P, stdin: 'Test rule 2.\n' })).code).toBe(0);

    expect((await vibem(['rules', 'show'], P)).out).toEqual([
      '── every run (global, v1) ──',
      'Global rule.',
      '',
      '── every run (project, v1) ──',
      'Project rule.',
      '',
      '── test runs (project, v2) ──',
      'Test rule 2.',
    ]);
    expect((await vibem(['rules', 'show', '--mode', 'dev'], P)).out).toHaveLength(5);
    expect((await vibem(['rules', 'show', '--global'], P)).out).toEqual([
      '── every run (global, v1) ──',
      'Global rule.',
    ]);

    const history = await vibem(['rules', 'history', '--mode', 'test'], P);
    expect(history.out[0]).toMatch(/^rules\.test {2}v2 {2}project/);
    expect(history.out.slice(1).map((l) => l.split('  ')[0])).toEqual(['v2', 'v1']);
    expect((await vibem(['rules', 'revert', '1', '--mode', 'test'], P)).out[0]).toMatch(/^reverted rules\.test {2}v3/);

    // The test harness carries both layers' rules.
    const harness = (await vibem(['prompt', 'preview', '--mode', 'test'], P)).out.join('\n');
    expect(harness).toContain(
      '## Additional instructions (global)\nGlobal rule.\n\n## Additional instructions (project)\nProject rule.\n\n' +
        '## Additional instructions (test runs)\nTest rule.',
    );
    const blocks = (await vibem(['prompt', 'preview', '--mode', 'test', '--blocks'], P)).out;
    expect(blocks).toContainEqual(
      expect.stringMatching(/^rules\.test\.project {2}~\d+ {2}prompts\/rules\.test \(project\)$/),
    );

    expect((await vibem(['rules', 'clear', '--mode', 'test'], P)).out[0]).toMatch(/^cleared rules\.test {2}v4/);
    expect((await vibem(['prompt', 'preview', '--mode', 'test'], P)).out.join('\n')).not.toContain('Test rule.');
    // A project without its own rules of a mode has no history of them; usage errors.
    expect((await vibem(['rules', 'history', '--mode', 'merge'], P)).code).not.toBe(0);
    expect((await vibem(['rules', 'set', '--mode', 'research', '-f', '-'], { ...P, stdin: 'x' })).code).toBe(2);
    expect((await vibem(['rules', 'set'], P)).code).toBe(2);
    expect((await vibem(['rules', 'set', '-f', '-'], { ...P, stdin: ' \n' })).code).toBe(2);
  });

  it('show finds the rules past the first page of prompts (VM-1975)', async () => {
    const id = m.db.repos.projects.resolve('know-proj')!.id;
    // 200 project prompts that sort before `rules.*` fill the first page of the listing.
    for (let i = 0; i < 200; i++) {
      m.db.repos.prompts.put({ project_id: id, name: `a${i}`, body: 'test', author: 'owner', agent_editable: false });
    }
    expect((await vibem(['rules', 'set', '--mode', 'dev', '-f', '-'], { ...P, stdin: 'Check pagination.' })).code).toBe(
      0,
    );
    const shown = (await vibem(['rules', 'show', '--mode', 'dev'], P)).out;
    expect(shown.join('\n')).toContain('Check pagination.');
    // Common rules (set by the test before, when it ran) first, then the mode's.
    const titles = shown.filter((l) => l.startsWith('── '));
    expect(titles.at(-1)).toMatch(/^── dev runs \(project, v\d+\) ──$/);
    expect(titles.slice(0, -1).every((t) => t.startsWith('── every run ('))).toBe(true);
  });
});

describe('vibem search', () => {
  it('one line per hit: type key/id title (status) snippet; --type, --project, -n', async () => {
    await vibem(['project', 'new', 'Search Proj']);
    const key = await newTask('search-proj', 'Implement playlist export');
    await vibem(['memory', 'add', '-k', 'note', 'Playlist format', '-b', 'M3U playlists only', '-p', 'search-proj']);
    await vibem(['ask', 'Which playlist format?', '-p', 'search-proj']);

    const res = await vibem(['search', 'playlist', '--project', 'search-proj']);
    expect(res.code).toBe(0);
    expect(res.out).toHaveLength(3);
    expect(res.out).toContainEqual(
      expect.stringMatching(
        new RegExp(`^task {2}${key} {2}Implement playlist export \\(\\w+\\) {2}.*\\*\\*playlist\\*\\*`, 'i'),
      ),
    );
    expect(res.out).toContainEqual(expect.stringMatching(/^memory {2}[0-9A-Z]{26} {2}Playlist format \(note\) {2}/));
    expect(res.out).toContainEqual(expect.stringMatching(/^inbox {2}[0-9A-Z]{26} {2}Which playlist format\? \(open\)/));

    expect(
      (await vibem(['search', 'playlist', '--type', 'memory,inbox'])).out.map((l) => l.split('  ')[0]).sort(),
    ).toEqual(['inbox', 'memory']);
    expect((await vibem(['search', 'playlist', '-n', '1'])).out).toHaveLength(1);
    const json = parse<{ items: { type: string; rank: number }[] }>(
      (await vibem(['search', 'playlist', '--json'])).out,
    );
    expect(json.items).toHaveLength(3);
    expect((await vibem(['search', 'zzzznothing'])).out).toEqual(['(no hits)']);
    expect((await vibem(['search', 'x', '--type', 'bogus'])).code).toBe(1);
    expect((await vibem(['search', 'x', '-n', '500'])).code).toBe(2);
    expect((await vibem(['search'])).code).toBe(2);
  });

  it('--open, --status, --any and --min-match (VM-891)', async () => {
    await vibem(['project', 'new', 'Dup Proj']);
    const D = { env: { VIBEM_PROJECT: 'dup-proj' } };
    const open = await newTask('dup-proj', 'Playlist sync drops tracks after a conflict');
    const done = await newTask('dup-proj', 'Playlist sync conflict loses tracks');
    expect((await vibem(['task', 'done', done], D)).code).toBe(0);
    const draft = 'When playlists conflict the sync drops tracks';
    expect((await vibem(['search', draft, '-p', 'dup-proj'])).out).toEqual(['(no hits)']);
    const any = await vibem(['search', draft, '-p', 'dup-proj', '--any']);
    expect(any.out.map((l) => l.split('  ')[1])).toEqual([open, done]);
    expect(any.out[0]).toMatch(/ {2}5\/5 words {2}/);
    const anyOpen = await vibem(['search', draft, '-p', 'dup-proj', '--any', '--open']);
    expect(anyOpen.out.map((l) => l.split('  ')[1])).toEqual([open]);
    expect((await vibem(['search', 'playlist', '-p', 'dup-proj', '--status', 'done'])).out).toHaveLength(1);
    expect((await vibem(['search', draft, '-p', 'dup-proj', '--any', '--min-match', '5'])).out).toHaveLength(1);
    expect((await vibem(['search', 'x', '--open', '--status', 'done'])).code).toBe(2);
    expect((await vibem(['search', 'x', '--min-match', '2'])).code).toBe(2);
  });
});

describe('vibem task similar (VM-891)', () => {
  it('top open tasks for a draft title and description; --all adds done and cancelled', async () => {
    await vibem(['project', 'new', 'Sim Proj']);
    const S = { env: { VIBEM_PROJECT: 'sim-proj' } };
    const near = await newTask('sim-proj', 'Node agent memory grows until the run is killed');
    const partial = await newTask('sim-proj', 'Node agent restarts on a lost heartbeat');
    const closed = await newTask('sim-proj', 'Agent memory leak on long runs');
    await newTask('sim-proj', 'Login page typo');
    expect((await vibem(['task', 'done', closed], S)).code).toBe(0);

    const res = await vibem(['task', 'similar', 'Node agent memory keeps growing during long runs'], S);
    expect(res.code).toBe(0);
    expect(res.out[0]).toMatch(
      new RegExp(`^${near} {2}ready {2}Node agent memory grows until the run is killed {2}\\d+/\\d+ words$`),
    );
    expect(res.out.join('\n')).not.toContain(closed);
    expect(res.out.join('\n')).not.toContain('Login page typo');

    const all = await vibem(['task', 'similar', 'Node agent memory keeps growing during long runs', '--all'], S);
    expect(all.out.map((l) => l.split('  ')[0])).toContain(closed);

    // A description adds words; the threshold stays about half of the title's words.
    const withBody = await vibem(['task', 'similar', 'Agent restarts', '-d', '@draft.md', '--json'], {
      ...S,
      files: { 'draft.md': 'After a lost heartbeat the node agent restarts and the run is lost.' },
    });
    const items = parse<{ items: { key: string; matched: number; words: number }[] }>(withBody.out).items;
    expect(items.map((i) => i.key)).toContain(partial);
    expect(items.every((i) => i.matched >= 1 && i.words > 2)).toBe(true);

    expect((await vibem(['task', 'similar', 'zzzz qqqq'], S)).out).toEqual([
      '(no similar open tasks; --all includes done and cancelled)',
    ]);
    expect((await vibem(['task', 'similar', 'x', '-n', '500'], S)).code).toBe(2);
  });
});
