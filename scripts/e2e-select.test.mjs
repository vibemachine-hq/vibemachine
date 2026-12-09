import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { selectE2e } from './e2e-select.mjs';

const map = JSON.parse(readFileSync(new URL('../e2e/affected.json', import.meta.url), 'utf8'));
const sel = (files, env = {}) => selectE2e(files, map, env);

describe('selectE2e', () => {
  it('maps a single page to its tests', () => {
    const s = sel(['packages/web/src/pages/InboxPage.tsx', 'packages/web/src/pages/InboxPage.test.tsx']);
    expect(s.mode).toBe('subset');
    expect(s.grep).toMatch(/inbox/);
    expect(s.reason).toContain('InboxPage.tsx');
  });
  it('runs nothing for node/master/cli/docs-only changes', () => {
    const s = sel(['packages/node/src/x.ts', 'packages/master/src/y.ts', 'docs/SPEC.md', 'packages/cli/src/z.ts']);
    expect(s.mode).toBe('none');
  });
  it('runs the full suite when there is nothing to diff (the merge target itself)', () => {
    expect(sel([]).mode).toBe('full');
    expect(sel(['']).reason).toMatch(/merge target/);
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
  ])('runs the full suite for %s', (f) => {
    expect(sel([f, 'packages/web/src/pages/InboxPage.tsx']).mode).toBe('full');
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
  it('overrides: =all forces full; helpers.ts edits are full; an area spec runs alone', () => {
    expect(sel(['packages/node/a.ts'], { VIBEM_GATE_E2E: 'all' }).mode).toBe('full');
    expect(sel(['e2e/helpers.ts']).mode).toBe('full');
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
