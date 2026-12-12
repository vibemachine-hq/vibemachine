import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from './schema.js';
import {
  changedPackages,
  preGateCommandsSummary,
  preGateDecision,
  preGateLine,
  sharedPathMatch,
  type PreGateConfig,
} from './merge-gate.js';

const cfg = (over: Partial<PreGateConfig> = {}): PreGateConfig => ({
  shared_paths: ['packages/shared/src/config/', 'packages/master/src/runs/service.ts', 'e2e/*.ts', 'docs/**/*.md'],
  max_packages: 2,
  max_tasks: 5,
  commands: ['pnpm test'],
  ...over,
});

describe('sharedPathMatch', () => {
  it.each([
    ['packages/shared/src/config/', 'packages/shared/src/config/meta.ts', true],
    ['packages/shared/src/config/', 'packages/shared/src/configs.ts', false],
    ['packages/master/src/runs/service.ts', 'packages/master/src/runs/service.ts', true],
    ['packages/master/src/runs/service.ts', 'packages/master/src/runs/service.test.ts', false],
    // A path without a trailing slash covers a directory too, but not a sibling with the same prefix.
    ['packages/web/src/shell', 'packages/web/src/shell/Layout.tsx', true],
    ['packages/web/src/shell', 'packages/web/src/shellx.ts', false],
    ['e2e/*.ts', 'e2e/fixtures.ts', true],
    ['e2e/*.ts', 'e2e/sub/fixtures.ts', false],
    ['docs/**/*.md', 'docs/SPEC.md', true],
    ['docs/**/*.md', 'docs/design/x/README.md', true],
    ['packages/*/src/index.ts', 'packages/web/src/index.ts', true],
    ['./e2e/helpers.ts', 'e2e/helpers.ts', true],
    ['', 'e2e/helpers.ts', false],
  ])('%s ~ %s → %s', (pattern, path, want) => {
    expect(sharedPathMatch(pattern, path)).toBe(want);
  });
});

describe('changedPackages', () => {
  it('counts packages under the monorepo roots only, once each', () => {
    expect(
      changedPackages([
        'packages/master/src/a.ts',
        'packages/master/src/b.ts',
        'apps/site/index.html',
        'docs/SPEC.md',
        'packages/README.md',
        'package.json',
      ]),
    ).toEqual(['apps/site', 'packages/master']);
  });
});

describe('preGateDecision', () => {
  it('is off without commands (the default), whatever the branch touches', () => {
    expect(DEFAULT_CONFIG.merge.pre_gate.commands).toEqual([]);
    const d = preGateDecision(DEFAULT_CONFIG.merge.pre_gate, {
      paths: ['packages/shared/src/config/meta.ts'],
      tasks: 50,
    });
    expect(d.needed).toBe(false);
    expect(preGateDecision(cfg({ commands: [] }), { paths: ['packages/shared/src/config/meta.ts'] }).needed).toBe(
      false,
    );
  });

  it('a shared area needs the gate and names the area and the files', () => {
    const d = preGateDecision(cfg(), {
      paths: ['packages/shared/src/config/meta.ts', 'packages/shared/src/config/schema.ts', 'packages/master/src/x.ts'],
      tasks: 1,
    });
    expect(d).toEqual({
      needed: true,
      reasons: ['shared area packages/shared/src/config/ (2 files)'],
      shared: ['packages/shared/src/config/meta.ts', 'packages/shared/src/config/schema.ts'],
      packages: ['packages/master', 'packages/shared'],
    });
  });

  it('a branch outside the shared areas keeps targeted tests', () => {
    const d = preGateDecision(cfg(), {
      paths: ['packages/master/src/push/ntfy.ts', 'packages/master/src/push/x.ts'],
      tasks: 2,
    });
    expect(d.needed).toBe(false);
    expect(d.reasons).toEqual([]);
  });

  it('too many packages or tasks need the gate; at the threshold they do not', () => {
    const three = ['packages/a/x.ts', 'packages/b/x.ts', 'packages/c/x.ts'];
    expect(preGateDecision(cfg(), { paths: three }).reasons).toEqual(['3 packages changed (more than 2)']);
    expect(preGateDecision(cfg(), { paths: three.slice(0, 2), tasks: 5 }).needed).toBe(false);
    expect(preGateDecision(cfg(), { paths: [], tasks: 6 }).reasons).toEqual(['6 tasks (more than 5)']);
    expect(preGateDecision(cfg({ max_packages: null, max_tasks: null }), { paths: three, tasks: 99 }).needed).toBe(
      false,
    );
  });
});

describe('preGateLine (VM-1700)', () => {
  const commands = ['pnpm test', 'pnpm e2e --grep @smoke'];
  it('names the commands and the result with the test count', () => {
    expect(preGateLine({ state: 'passed', commands, tests: { passed: 412, failed: 0 } })).toBe(
      'pre-merge gate: pnpm test + pnpm e2e --grep @smoke — passed (412 tests)',
    );
    expect(preGateLine({ state: 'failed', commands, tests: { passed: 410, failed: 2 } })).toBe(
      'pre-merge gate: pnpm test + pnpm e2e --grep @smoke — failed (412 tests, 2 failed)',
    );
    expect(preGateLine({ state: 'failed', commands, tests: null })).toBe(
      'pre-merge gate: pnpm test + pnpm e2e --grep @smoke — failed',
    );
  });
  it('says pending with the hold, and the owner card outcomes', () => {
    expect(preGateLine({ state: 'pending', hold: 'VM-9', commands: [] })).toBe(
      'pre-merge gate: gate commands — pending (hold VM-9)',
    );
    expect(preGateLine({ state: 'approved', commands })).toMatch(/— merged by the owner without the gate$/);
    expect(preGateLine({ state: 'declined', commands })).toMatch(/— declined by the owner$/);
  });
  it('keeps the commands summary short', () => {
    const s = preGateCommandsSummary(['x'.repeat(100), 'y'.repeat(100), 'z'.repeat(100)]);
    expect(s.length).toBeLessThanOrEqual(160);
    expect(s.endsWith('…')).toBe(true);
  });
});
