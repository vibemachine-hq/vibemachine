import { DEV_VERIFICATION, SCHEDULED_MODES, type HistoryEntry } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  BUILDER_MODES,
  blockLayer,
  reflow,
  OPTION_GROUPS,
  builderVersions,
  changeCount,
  diffBuilder,
  draftValue,
  mergePatch,
  sourceOf,
  withValue,
  timingsLine,
} from './model.js';

const entry = (seq: number, version: number, pb: object | undefined, layer: 'global' | 'project' = 'project') =>
  ({
    seq,
    version,
    actor: 'owner',
    at: '2026-11-26T10:00:00Z',
    data:
      layer === 'project' ? { config_overrides: pb ? { prompt_builder: pb } : {} } : { data: { prompt_builder: pb } },
  }) as unknown as HistoryEntry;

describe('prompt builder model (task 143)', () => {
  it('sets and removes draft values per mode and layer', () => {
    let d = withValue({}, 'dev', 'full_gate', 'never');
    d = withValue(d, null, 'extra', 'Be brief.');
    expect(d).toEqual({ dev: { full_gate: 'never' }, extra: 'Be brief.' });
    expect(draftValue(d, 'dev', 'full_gate')).toBe('never');
    expect(withValue(d, 'dev', 'full_gate', undefined)).toEqual({ extra: 'Be brief.' });
  });

  it('merge patch turns the saved layer into the draft (removed keys → null)', () => {
    const saved = { dev: { full_gate: 'never', max_tasks: 2 }, extra: 'x' };
    const draft = { dev: { full_gate: 'always' }, test: { focus: ['checkout'] } };
    expect(mergePatch(saved, draft)).toEqual({
      dev: { full_gate: 'always', max_tasks: null },
      extra: null,
      test: { focus: ['checkout'] },
    });
    expect(mergePatch(saved, saved)).toEqual({});
  });

  it('diffs and versions: only versions that changed the builder, newest first', () => {
    expect(diffBuilder({ dev: { a: 1 } }, { dev: { a: 2, b: [1] } })).toEqual([
      { path: 'dev.a', from: 1, to: 2 },
      { path: 'dev.b', from: undefined, to: [1] },
    ]);
    const versions = builderVersions(
      [
        entry(9, 4, { dev: { full_gate: 'never' }, extra: 'y' }),
        entry(7, 3, { dev: { full_gate: 'never' } }),
        entry(5, 2, { dev: { full_gate: 'never' } }), // a change elsewhere in the project: not a builder version
        entry(3, 1, undefined),
      ],
      'project',
    );
    expect(versions.map((v) => v.version)).toEqual([4, 2, 1]); // v1: before any builder option
    expect(versions[0]!.changes).toEqual([{ path: 'extra', from: undefined, to: 'y' }]);
    expect(builderVersions([entry(1, 1, { merge: { ask_owner: 'never' } }, 'global')], 'global')[0]!.builder).toEqual({
      merge: { ask_owner: 'never' },
    });
  });

  it('provenance: the edited layer while set in the draft, else the saved chain', () => {
    const explain = new Map([['prompt_builder.dev.full_gate', 'global' as const]]);
    expect(sourceOf(explain, 'dev', 'full_gate', { dev: { full_gate: 'never' } }, {}, 'project')).toBe('project');
    expect(sourceOf(explain, 'dev', 'full_gate', {}, {}, 'project')).toBe('global');
    expect(sourceOf(new Map(), 'dev', 'max_tasks', {}, {}, 'project')).toBe('default');
  });
});

describe('changeCount', () => {
  it('pluralises', () => {
    expect(changeCount(0)).toBe('0 changes');
    expect(changeCount(1)).toBe('1 change');
    expect(changeCount(2)).toBe('2 changes');
  });
});

describe('builder modes (VM-262)', () => {
  it('come from the shared list of scheduled modes, research included, each with its option groups', () => {
    expect(BUILDER_MODES).toEqual(SCHEDULED_MODES);
    expect(BUILDER_MODES).toContain('research');
    for (const m of BUILDER_MODES) expect(OPTION_GROUPS[m].length).toBeGreaterThan(0);
    expect(OPTION_GROUPS.research.flatMap((g) => g.options.map((o) => o.key))).toEqual(['forbid']);
    expect(withValue({}, 'research', 'extra', 'Cite sources.')).toEqual({ research: { extra: 'Cite sources.' } });
  });
});

describe('dev testing options (VM-1123)', () => {
  it('the Testing group offers verification and allow_e2e and saves them in the dev layer', () => {
    const testing = OPTION_GROUPS.dev.find((g) => g.title === 'Testing')!;
    expect(testing.options.map((o) => o.key)).toEqual([
      'targeted_tests',
      'verification',
      'allow_e2e',
      'full_gate',
      'ui_checks',
    ]);
    const verification = testing.options.find((o) => o.key === 'verification')!;
    expect(verification.kind === 'enum' && verification.choices.map(([v]) => v)).toEqual([...DEV_VERIFICATION]);
    expect(testing.options.find((o) => o.key === 'allow_e2e')?.kind).toBe('bool');
    let d = withValue({}, 'dev', 'verification', 'full');
    d = withValue(d, 'dev', 'allow_e2e', true);
    expect(d).toEqual({ dev: { verification: 'full', allow_e2e: true } });
    expect(mergePatch({ dev: { verification: 'targeted' } }, d)).toEqual({
      dev: { verification: 'full', allow_e2e: true },
    });
  });
});

describe('preview blocks (VM-733)', () => {
  it('reflow joins hard-wrapped lines, keeps lists, headings, blank lines and code fences', () => {
    const src = [
      '# Development run',
      'You run unattended inside VibeMachine: a fresh',
      'session per run.',
      '',
      '## Protocol',
      '- `vibem` talks to VibeMachine (credentials are set; `--json` for machine-readable',
      '  output):',
      '  - nested item',
      '  continued',
      '1. first',
      '```',
      'keep this',
      'as is',
      '```',
    ].join('\n');
    expect(reflow(src)).toBe(
      [
        '# Development run',
        'You run unattended inside VibeMachine: a fresh session per run.',
        '',
        '## Protocol',
        '- `vibem` talks to VibeMachine (credentials are set; `--json` for machine-readable output):',
        '  - nested item continued',
        '1. first',
        '```',
        'keep this',
        'as is',
        '```',
      ].join('\n'),
    );
  });

  it('blockLayer: project over global over default', () => {
    expect(blockLayer([{ source: 'default' }])).toBe('default');
    expect(blockLayer([{ source: 'default' }, { source: 'global' }])).toBe('global');
    expect(blockLayer([{ source: 'global' }, { source: 'project' }])).toBe('project');
  });
});

describe('timingsLine (VM-1601)', () => {
  it('names the run length and the derived timings', () => {
    expect(timingsLine({ max_run_minutes: 120, min_minutes_for_new_task: 30, warn_before_minutes: 15 })).toBe(
      'Run length 120 min: no new task in the last 30 min, a time-left warning 15 min before (derived from the run length).',
    );
    expect(timingsLine({ max_run_minutes: 3, min_minutes_for_new_task: 0, warn_before_minutes: 0 })).toBe(
      'Run length 3 min: new tasks until the end, no time-left warning (derived from the run length).',
    );
  });
});
