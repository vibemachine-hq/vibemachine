// Task footprints (VM-1643, proposal VM-1592 §4.2): text paths, the two-level cut, hot files, sources and overlap;
// learned footprints and computed hot files (VM-1610).
import { describe, expect, it } from 'vitest';
import {
  cutPath,
  footprintOverlap,
  hotFiles,
  isHotPath,
  learnedGlobs,
  LEARNED_FILES_MAX,
  type MergedTask,
  mergedTaskOf,
  normTaskPaths,
  taskFootprint,
  textPaths,
} from './footprint.js';

const task = (text: string, paths?: string[]) => ({ title: '', description: text, acceptance: [], paths });

describe('textPaths', () => {
  it('finds repo paths, files with line numbers and globs in prose and code spans', () => {
    expect(
      textPaths(
        'Likely: the column scroller class (BoardPage.tsx:1484) in `packages/web/src/pages/board/BoardPage.tsx:1484`; ' +
          'see docs/SPEC.md, e2e/screens-*.spec.ts and packages/master/src/runs/placement*. Also ./scripts/gate.sh.',
      ),
    ).toEqual([
      'packages/web/src/pages/board/BoardPage.tsx',
      'docs/SPEC.md',
      'e2e/screens-*.spec.ts',
      'packages/master/src/runs/placement*',
      'scripts/gate.sh',
    ]);
  });

  it('a directory counts when it starts at a usual repo directory or ends with a slash', () => {
    // A lone `lib/` is too vague to count.
    expect(textPaths('change packages/web/src and lib/ and foo/bar/ but not tools/x')).toEqual([
      'packages/web/src',
      'foo/bar',
    ]);
  });

  it('ignores URLs, host names, absolute and parent paths, dates, fractions and word pairs', () => {
    expect(
      textPaths(
        'See https://github.com/vibemachine-hq/vibemachine/blob/develop/docs/SPEC.md and gitea.example.com/org/repo; ' +
          'not /etc/passwd, ../secret/x.ts, 2026/12/01, 1/3, API/CLI/MCP, and/or, beside_dev/exclusive.',
      ),
    ).toEqual([]);
  });
});

describe('cutPath', () => {
  it('cuts to two directory levels below a package root, keeps shallow files and globs', () => {
    expect(cutPath('packages/web/src/pages/board/BoardPage.tsx')).toBe('packages/web/src/pages/**');
    expect(cutPath('packages/master/src/scheduler/service.ts')).toBe('packages/master/src/scheduler/service.ts');
    expect(cutPath('packages/web/src')).toBe('packages/web/src/**');
    expect(cutPath('packages/master/src/runs/placement*')).toBe('packages/master/src/runs/placement*');
    expect(cutPath('packages/master/src/runs/deep/x/*.ts')).toBe('packages/master/src/runs/**');
    expect(cutPath('docs/SPEC.md')).toBe('docs/SPEC.md');
    expect(cutPath('docs/design/proposals/VM-1598/README.md')).toBe('docs/design/**');
    expect(cutPath('e2e/screens-*.spec.ts')).toBe('e2e/screens-*.spec.ts');
    expect(cutPath('scripts')).toBe('scripts/**');
  });
});

describe('taskFootprint', () => {
  it('takes the lane first, then the task paths, then the text', () => {
    const t = task('Fix packages/web/src/pages/board/BoardPage.tsx', ['packages/master/src/scheduler/**']);
    expect(taskFootprint(t, { laneGlobs: ['packages/node/**'] })).toEqual({
      source: 'lane',
      globs: ['packages/node/**'],
    });
    expect(taskFootprint(t)).toEqual({ source: 'paths', globs: ['packages/master/src/scheduler/**'] });
    expect(taskFootprint({ ...t, paths: [] })).toEqual({ source: 'text', globs: ['packages/web/src/pages/**'] });
    expect(taskFootprint(task('Make the board faster'))).toEqual({ source: null, globs: [] });
  });

  it('leaves hot files out: lockfiles anywhere and docs/CONFIG.md; a task naming only those has none', () => {
    expect(taskFootprint(task('bump pnpm-lock.yaml and docs/CONFIG.md; packages/cli/yarn.lock'))).toEqual({
      source: null,
      globs: [],
    });
    expect(taskFootprint(task('x'), {}).globs).toEqual([]);
    expect(taskFootprint(task('', ['pnpm-lock.yaml', 'docs/API.md']))).toEqual({
      source: 'paths',
      globs: ['docs/API.md'],
    });
    expect(taskFootprint(task('touches docs/SPEC.md'), { hot: ['docs/SPEC.md'] }).source).toBeNull();
    expect(isHotPath('./packages/web/package-lock.json')).toBe(true);
    expect(isHotPath('docs/SPEC.md')).toBe(false);
  });

  it('reads title and acceptance too', () => {
    const t = { title: 'e2e: fix e2e/screens-chat.spec.ts', description: '', acceptance: ['docs/API.md updated'] };
    expect(taskFootprint(t).globs).toEqual(['e2e/screens-chat.spec.ts', 'docs/API.md']);
  });
});

describe('footprintOverlap and normTaskPaths', () => {
  it('uses the lanes glob test; no footprint overlaps nothing', () => {
    const web = taskFootprint(task('packages/web/src/pages/board/BoardPage.tsx'));
    const drawer = taskFootprint(task('', ['packages/web/src/pages/board/TaskDrawer.tsx']));
    const cli = taskFootprint(task('packages/cli/src/commands/tasks.ts'));
    expect(footprintOverlap(web, drawer)).toEqual([
      ['packages/web/src/pages/**', 'packages/web/src/pages/board/TaskDrawer.tsx'],
    ]);
    expect(footprintOverlap(web, cli)).toEqual([]);
    expect(footprintOverlap(web, { source: null, globs: [] })).toEqual([]);
  });

  it('compares learned file paths literally: a bracketed route is no character class (VM-1973)', () => {
    const learned = (...globs: string[]) => ({ source: 'learned' as const, globs });
    const paths = (...globs: string[]) => ({ source: 'paths' as const, globs });
    // The probe: `[slug]` as a pattern met `contact.tsx`'s first letter… now a different file is disjoint.
    expect(footprintOverlap(learned('pages/[slug].tsx'), paths('pages/contact.tsx'))).toEqual([]);
    expect(footprintOverlap(paths('pages/contact.tsx'), learned('pages/[slug].tsx'))).toEqual([]);
    expect(footprintOverlap(learned('pages/[slug].tsx'), learned('pages/s.tsx', 'src/{a,b}.ts'))).toEqual([]);
    expect(footprintOverlap(learned('src/{a,b}.ts', 'a/*.md'), learned('src/a.ts', 'a/x.md'))).toEqual([]);
    // The same file still conflicts, whichever side holds it and even when the explicit side has brackets.
    expect(footprintOverlap(learned('pages/[slug].tsx'), paths('pages/[slug].tsx'))).toEqual([
      ['pages/[slug].tsx', 'pages/[slug].tsx'],
    ]);
    expect(footprintOverlap(learned('pages/[slug].tsx'), learned('pages/[slug].tsx'))).toEqual([
      ['pages/[slug].tsx', 'pages/[slug].tsx'],
    ]);
    // Explicit wildcards and directories of the other side still own the learned file.
    expect(footprintOverlap(paths('pages/**'), learned('pages/[slug].tsx'))).toEqual([
      ['pages/**', 'pages/[slug].tsx'],
    ]);
    expect(footprintOverlap(learned('pages/[slug].tsx'), paths('pages/*.tsx'))).toEqual([
      ['pages/[slug].tsx', 'pages/*.tsx'],
    ]);
    expect(footprintOverlap(learned('pages/[slug].tsx'), paths('pages'))).toEqual([['pages/[slug].tsx', 'pages']]);
    expect(footprintOverlap(learned('./pages/a.tsx'), paths('pages/a.tsx/'))).toEqual([
      ['./pages/a.tsx', 'pages/a.tsx/'],
    ]);
    expect(footprintOverlap(learned('pages/a.tsx'), paths('pages/b.tsx', 'docs/*.md'))).toEqual([]);
  });

  it('normalizes stored paths', () => {
    expect(normTaskPaths([' ./packages/web/ ', 'packages/web', '', 'docs//SPEC.md'])).toEqual([
      'packages/web',
      'docs/SPEC.md',
    ]);
  });
});

const merged = (
  id: string,
  paths: string[],
  rel: Partial<MergedTask> = {},
  at = `2026-12-10T10:${id.padStart(2, '0')}:00Z`,
) => ({ id, parent_id: null, milestone_id: null, labels: [], at, paths, ...rel }) satisfies MergedTask;

describe('mergedTaskOf (VM-1610)', () => {
  it('joins the repos of a task: latest merge time, normalized unique paths; null without records', () => {
    const base = { id: 't1', parent_id: null, milestone_id: 'm1', labels: ['x'] };
    expect(mergedTaskOf({ ...base, merged: null })).toBeNull();
    expect(mergedTaskOf({ ...base, merged: {} })).toBeNull();
    expect(
      mergedTaskOf({
        ...base,
        merged: {
          workspace: { at: '2026-12-10T10:00:00Z', paths: ['docs/SPEC.md', './packages/web/src/a.ts'] },
          internal: { at: '2026-12-10T11:00:00Z', paths: ['docs/SPEC.md', 'deploy/lib.sh'] },
        },
      }),
    ).toEqual({
      ...base,
      at: '2026-12-10T11:00:00Z',
      paths: ['docs/SPEC.md', 'packages/web/src/a.ts', 'deploy/lib.sh'],
    });
  });
});

describe('hotFiles (VM-1610)', () => {
  it('adds files more than 30 % of the last 100 merged tasks changed; lockfiles stay implicit', () => {
    // 20 tasks: SPEC in 7 (35 %), API in 6 (30 %, not more), the lockfile in all.
    const tasks = Array.from({ length: 20 }, (_, i) =>
      merged(String(i), [
        `packages/web/src/f${i}.ts`,
        'pnpm-lock.yaml',
        ...(i < 7 ? ['docs/SPEC.md'] : []),
        ...(i >= 14 ? ['docs/API.md'] : []),
      ]),
    );
    expect(hotFiles(tasks)).toEqual(['docs/CONFIG.md', 'docs/SPEC.md']);
  });

  it('takes only the newest 100 and those merged before a time; under 10 tasks only the fixed list', () => {
    const old = Array.from({ length: 100 }, (_, i) =>
      merged(`o${i}`, ['docs/SPEC.md'], {}, `2026-11-01T00:00:${String(i % 60).padStart(2, '0')}Z`),
    );
    const fresh = Array.from({ length: 100 }, (_, i) => merged(`n${i}`, [`src/f${i}.ts`], {}, '2026-12-01T00:00:00Z'));
    expect(hotFiles([...old, ...fresh])).toEqual(['docs/CONFIG.md']);
    expect(hotFiles([...old, ...fresh], { before: '2026-11-30T00:00:00Z' })).toEqual([
      'docs/CONFIG.md',
      'docs/SPEC.md',
    ]);
    expect(hotFiles(old.slice(0, 9))).toEqual(['docs/CONFIG.md']);
  });
});

describe('learnedGlobs (VM-1610)', () => {
  const pool = [
    merged('1', ['packages/web/src/pages/board/Lanes.tsx', 'docs/SPEC.md'], { parent_id: 'P' }),
    merged('2', ['packages/master/src/scheduler/service.ts', 'README.md'], { labels: ['workflow-v2'] }),
    merged('3', ['packages/cli/src/commands/cycle.ts'], { milestone_id: 'M27' }),
    merged('P', ['packages/master/src/tasks/service.ts']),
  ];
  const t = (rel: Partial<MergedTask>) => ({ id: 'me', parent_id: null, milestone_id: null, labels: [], ...rel });

  it('takes the files of the closest relation: parent, then a label; a milestone is no relation (VM-1899)', () => {
    const all = { parent_id: 'P', labels: ['workflow-v2'], milestone_id: 'M27' };
    // Siblings and the parent itself; SPEC is hot here.
    expect(learnedGlobs(t(all), pool, { hot: ['docs/SPEC.md'] })).toEqual([
      'packages/master/src/tasks/service.ts',
      'packages/web/src/pages/board/Lanes.tsx',
    ]);
    expect(learnedGlobs(t({ labels: ['workflow-v2'], milestone_id: 'M27' }), pool)).toEqual([
      'README.md',
      'packages/master/src/scheduler/service.ts',
    ]);
    expect(learnedGlobs(t({ milestone_id: 'M27' }), pool)).toEqual([]);
    expect(learnedGlobs(t({ labels: ['other'] }), pool)).toEqual([]);
    // A parent learns from its subtasks.
    expect(learnedGlobs({ ...t({}), id: 'P' }, pool, { hot: ['docs/SPEC.md'] })).toEqual([
      'packages/web/src/pages/board/Lanes.tsx',
    ]);
  });

  it('never learns a directory: no package or pages glob, at most LEARNED_FILES_MAX files', () => {
    const many = Array.from({ length: 80 }, (_, i) => `packages/web/src/pages/p${String(i).padStart(2, '0')}.tsx`);
    const globs = learnedGlobs(t({ labels: ['ui'] }), [merged('1', many, { labels: ['ui'] })]);
    expect(globs).toHaveLength(LEARNED_FILES_MAX);
    expect(globs.every((g) => !/[*?]/.test(g))).toBe(true);
  });

  it('a CI-only task is not held by web work in progress (VM-1899)', () => {
    const p = [
      merged('1', ['packages/master/src/git/ci-failures.ts'], { labels: ['ci'], milestone_id: 'M30' }),
      merged('2', ['packages/web/src/pages/usage/UsagePage.tsx'], { labels: ['ui'], milestone_id: 'M30' }),
    ];
    const ci = taskFootprint(task('CI failures: one task per workflow run'), {
      learned: () => learnedGlobs(t({ labels: ['ci', 'dedupe'], milestone_id: 'M30' }), p),
    });
    expect(ci).toEqual({ source: 'learned', globs: ['packages/master/src/git/ci-failures.ts'] });
    const web = taskFootprint(task('Usage page: per-account chart in packages/web/src/pages/usage/'));
    expect(footprintOverlap(ci, web)).toEqual([]);
  });

  it('falls through a relation whose tasks changed only hot files', () => {
    const p = [
      merged('1', ['pnpm-lock.yaml', 'docs/CONFIG.md'], { parent_id: 'P' }),
      merged('2', ['docs/a.md', 'docs/proposals/b.md'], { labels: ['docs'] }),
    ];
    expect(learnedGlobs(t({ parent_id: 'P', labels: ['docs'] }), p)).toEqual(['docs/a.md', 'docs/proposals/b.md']);
  });

  it('counts only tasks merged before a time, never the task itself', () => {
    const p = [
      merged('me', ['src/a/x.ts'], { labels: ['l'] }),
      merged('2', ['src/b/y.ts'], { labels: ['l'] }, '2026-12-11T00:00:00Z'),
    ];
    expect(learnedGlobs(t({ labels: ['l'] }), p)).toEqual(['src/b/y.ts']);
    expect(learnedGlobs(t({ labels: ['l'] }), p, { before: '2026-12-10T23:00:00Z' })).toEqual([]);
  });
});

describe('taskFootprint learned source (VM-1610)', () => {
  it('is the last source, read lazily, hot files left out of every source', () => {
    let calls = 0;
    const learned = () => (calls++, ['packages/web/src/pages/**']);
    expect(taskFootprint(task('touch docs/API.md'), { learned }).source).toBe('text');
    expect(calls).toBe(0);
    expect(taskFootprint(task('Make the board faster'), { learned })).toEqual({
      source: 'learned',
      globs: ['packages/web/src/pages/**'],
    });
    expect(taskFootprint(task('x'), { learned: ['docs/SPEC.md'], hot: ['docs/SPEC.md'] }).source).toBeNull();
    expect(taskFootprint(task('x'), { laneGlobs: ['docs/SPEC.md'], hot: ['docs/SPEC.md'] }).source).toBeNull();
  });

  it('a hot file never causes an overlap', () => {
    const hot = hotFiles(Array.from({ length: 10 }, (_, i) => merged(String(i), ['docs/SPEC.md', `src/f${i}.ts`])));
    const a = taskFootprint(task('', ['docs/SPEC.md', 'packages/web/src/a.ts']), { hot });
    const b = taskFootprint(task('update docs/SPEC.md and packages/cli/src/x.ts'), { hot });
    expect(footprintOverlap(a, b)).toEqual([]);
  });
});
