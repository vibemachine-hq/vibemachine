// Task footprints (VM-1643, proposal VM-1592 §4.2): text paths, the two-level cut, hot files, sources and overlap.
import { describe, expect, it } from 'vitest';
import { cutPath, footprintOverlap, isHotPath, normTaskPaths, taskFootprint, textPaths } from './footprint.js';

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

  it('normalizes stored paths', () => {
    expect(normTaskPaths([' ./packages/web/ ', 'packages/web', '', 'docs//SPEC.md'])).toEqual([
      'packages/web',
      'docs/SPEC.md',
    ]);
  });
});
