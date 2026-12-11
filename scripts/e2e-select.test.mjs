import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  describe as describeSel,
  e2eTier,
  githubReport,
  runStats,
  selectE2e,
  smokeRuns,
  statsLine,
} from './e2e-select.mjs';

const map = JSON.parse(readFileSync(new URL('../e2e/affected.json', import.meta.url), 'utf8'));
const sel = (files, env = {}) => selectE2e(files, map, env);

describe('selectE2e', () => {
  it('maps a single page to its tests, on top of @smoke', () => {
    const s = sel(['packages/web/src/pages/InboxPage.tsx', 'packages/web/src/pages/InboxPage.test.tsx']);
    expect(s).toMatchObject({ mode: 'smoke', tier: 'smoke' });
    expect(s.grep).toMatch(/inbox/);
    expect(s.reason).toMatch(/^@smoke \+ affected: changed: .*InboxPage\.tsx/);
  });
  it('runs @smoke only for node/master/cli/docs-only changes', () => {
    const s = sel(['packages/node/src/x.ts', 'packages/master/src/y.ts', 'docs/SPEC.md', 'packages/cli/src/z.ts']);
    expect(s).toMatchObject({ mode: 'smoke', specs: [] });
    expect(s.grep).toBeUndefined();
    expect(s.reason).toMatch(/^@smoke only: no web, e2e or shared change/);
  });
  it('a diff-less gate (the merge target itself) runs @smoke, not the full suite (VM-1437)', () => {
    expect(sel([])).toMatchObject({ mode: 'smoke', specs: [] });
    expect(sel(['']).reason).toMatch(/^@smoke only: .*merge target.*Nightly gate/);
  });
  it('tiers: default smoke, all = full, 0 = none (VM-1437)', () => {
    expect(e2eTier({})).toBe('smoke');
    expect(e2eTier({ VIBEM_GATE_E2E: '' })).toBe('smoke');
    expect(e2eTier({ VIBEM_GATE_E2E: 'smoke' })).toBe('smoke');
    expect(e2eTier({ VIBEM_GATE_E2E: '1' })).toBe('smoke');
    expect(sel(['packages/web/src/pages/InboxPage.tsx'], { VIBEM_GATE_E2E: 'all' })).toMatchObject({
      mode: 'full',
      tier: 'all',
    });
    expect(sel(['packages/web/src/pages/InboxPage.tsx'], { VIBEM_GATE_E2E: '0' })).toMatchObject({
      mode: 'none',
      tier: 'off',
    });
  });
  it('smoke runs: @smoke first, then the affected tests without @smoke, so each test runs once', () => {
    const s = sel(['packages/web/src/pages/JobsPage.tsx', 'e2e/setup.spec.ts']);
    expect(smokeRuns(s)).toEqual([
      ['--grep', '@smoke'],
      ['setup.spec.ts', '--grep-invert', '@smoke'],
      ['screens-', '--grep', 'job', '--grep-invert', '@smoke'],
    ]);
    expect(smokeRuns(sel([]))).toEqual([['--grep', '@smoke']]);
    expect(describeSel({ ...s, tests: 12 })).toBe(
      'e2e tier smoke (12 tests) [@smoke; grep job; e2e/setup.spec.ts]: @smoke + affected: changed: packages/web/src/pages/JobsPage.tsx, e2e/setup.spec.ts (its own spec)',
    );
    expect(describeSel(sel([], { VIBEM_GATE_E2E: 'all' }))).toBe('e2e tier all, full suite: VIBEM_GATE_E2E=all');
    expect(describeSel(sel([], { VIBEM_GATE_E2E: '0' }))).toBe('e2e skipped (tier off): VIBEM_GATE_E2E=0');
  });
  it('run stats from the JSON reports for the job summary (VM-1437)', () => {
    const stats = runStats([
      { stats: { expected: 10, unexpected: 1, flaky: 2, skipped: 0, duration: 61_500 } },
      { stats: { expected: 5, unexpected: 0, flaky: 0, skipped: 1, duration: 120_000 } },
    ]);
    expect(stats).toEqual({ tests: 19, passed: 15, failed: 1, flaky: 2, skipped: 1, duration_ms: 181_500 });
    expect(statsLine(stats)).toBe('19 tests in 3 min 2 s: 15 passed, 2 flaky, 1 failed, 1 skipped');
    const { summary } = githubReport({ failed: [], flaky: [], outside: [], stats, selection: 'e2e tier all' });
    expect(summary).toContain('Tier: e2e tier all');
    expect(summary).toContain('19 tests in 3 min 2 s');
  });
  it.each([
    'packages/web/src/ui/Button.tsx',
    'packages/web/src/shell/Shell.tsx',
    'packages/web/src/App.tsx',
    'packages/web/src/styles.css',
    'packages/web/src/lib/api.ts',
    'packages/web/src/pages/Unknown.tsx',
    'e2e/fixtures.ts',
    'scripts/test-workers.mjs',
    'e2e/playwright.config.ts',
    'scripts/seed-ui.mjs',
    'pnpm-lock.yaml',
    'packages/shared/src/schemas/task.ts',
  ])("runs @smoke only (the full suite is the Nightly gate's) for %s", (f) => {
    const s = sel([f, 'packages/web/src/pages/InboxPage.tsx']);
    expect(s).toMatchObject({ mode: 'smoke', specs: [] });
    expect(s.grep).toBeUndefined();
    expect(s.reason).toMatch(/Nightly gate/);
  });
  it('unions several pages and runs an own spec on its own', () => {
    const s = sel([
      'packages/web/src/pages/JobsPage.tsx',
      'packages/web/src/pages/mcp/McpDrawer.tsx',
      'e2e/setup.spec.ts',
    ]);
    expect(s.grep).toBe('job|mcp');
    expect(s.specs).toEqual(['e2e/setup.spec.ts']);
  });
  it('overrides: =all forces full; helpers.ts edits are smoke only; an area spec runs alone', () => {
    expect(sel(['packages/node/a.ts'], { VIBEM_GATE_E2E: 'all' }).mode).toBe('full');
    expect(sel(['e2e/helpers.ts'])).toMatchObject({ mode: 'smoke', specs: [] });
    expect(sel(['e2e/screens-chat.spec.ts']).specs).toEqual(['e2e/screens-chat.spec.ts']);
  });
  // Titles are partly generated (`screen ${name}`), so match against every string literal of the spec; at run time a
  // selection that lists no test falls back to the full suite anyway.
  it('every rule grep matches some string of a listed spec (the screens-<area> files)', () => {
    const spec = map.specs.map((f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')).join('\n');
    const titles = [...spec.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);
    expect(titles.length).toBeGreaterThan(100);
    for (const r of map.rules) {
      const re = new RegExp(r.grep, 'i');
      expect(
        titles.some((t) => re.test(t)),
        r.grep,
      ).toBe(true);
    }
  });
  it('every rule path exists', async () => {
    const { existsSync } = await import('node:fs');
    for (const r of map.rules)
      for (const p of r.paths) expect(existsSync(new URL('../' + p, import.meta.url)), p).toBe(true);
  });
});
