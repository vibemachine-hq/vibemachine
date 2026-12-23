import { DEV_VERIFICATION, SCHEDULED_MODES, TEST_VERIFICATION, type HistoryEntry } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  BUILDER_MODES,
  hasOwnOptions,
  blockLayer,
  reflow,
  OPTION_GROUPS,
  builderVersions,
  changeCount,
  diffBuilder,
  draftValue,
  mergePatch,
  rebaseDraft,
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
    let d = withValue({}, 'dev', 'max_tasks', 3);
    d = withValue(d, null, 'extra', 'Be brief.');
    expect(d).toEqual({ dev: { max_tasks: 3 }, extra: 'Be brief.' });
    expect(draftValue(d, 'dev', 'max_tasks')).toBe(3);
    expect(withValue(d, 'dev', 'max_tasks', undefined)).toEqual({ extra: 'Be brief.' });
  });

  it('merge patch turns the saved layer into the draft (removed keys → null)', () => {
    const saved = { dev: { max_tasks: 3, subagents: 2 }, extra: 'x' };
    const draft = { dev: { max_tasks: 4 }, test: { focus: ['checkout'] } };
    expect(mergePatch(saved, draft)).toEqual({
      dev: { max_tasks: 4, subagents: null },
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
        entry(9, 4, { dev: { max_tasks: 3 }, extra: 'y' }),
        entry(7, 3, { dev: { max_tasks: 3 } }),
        entry(5, 2, { dev: { max_tasks: 3 } }), // a change elsewhere in the project: not a builder version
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
    const explain = new Map([['prompt_builder.dev.max_tasks', 'global' as const]]);
    expect(sourceOf(explain, 'dev', 'max_tasks', { dev: { max_tasks: 3 } }, {}, 'project')).toBe('project');
    expect(sourceOf(explain, 'dev', 'max_tasks', {}, {}, 'project')).toBe('global');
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
  it('come from the shared list of scheduled modes; research and design have no options of their own (VM-1840)', () => {
    expect(BUILDER_MODES).toEqual(SCHEDULED_MODES);
    expect(BUILDER_MODES).toContain('research');
    for (const m of ['dev', 'test', 'merge'] as const) expect(hasOwnOptions(m)).toBe(true);
    expect(hasOwnOptions('research')).toBe(false);
    expect(hasOwnOptions('design')).toBe(false);
  });
});

describe('verification levels (VM-1123, VM-1602)', () => {
  it('dev and test each offer one level and save it in their layer', () => {
    const dev = OPTION_GROUPS.dev.find((g) => g.title === 'Testing')!;
    expect(dev.options.map((o) => o.key)).toEqual(['verification', 'ui_checks']);
    const devLevel = dev.options.find((o) => o.key === 'verification')!;
    expect(devLevel.kind === 'enum' && devLevel.choices.map(([v]) => v)).toEqual([...DEV_VERIFICATION]);
    const test = OPTION_GROUPS.test.find((g) => g.title === 'Testing')!;
    const testLevel = test.options.find((o) => o.key === 'verification')!;
    expect(testLevel.kind === 'enum' && testLevel.choices.map(([v]) => v)).toEqual([...TEST_VERIFICATION]);
    let d = withValue({}, 'dev', 'verification', 'full');
    d = withValue(d, 'test', 'verification', 'queue');
    expect(d).toEqual({ dev: { verification: 'full' }, test: { verification: 'queue' } });
    expect(mergePatch({ dev: { verification: 'targeted' } }, d)).toEqual({
      dev: { verification: 'full' },
      test: { verification: 'queue' },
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

describe('rebaseDraft (VM-2589)', () => {
  const prev = { dev: { ui_checks: 'off', subagents: 2 }, test: { may_write_tests: true } };

  it('keeps edited options when the document changes, elsewhere or in other options', () => {
    const draft = withValue(prev, 'dev', 'ui_checks', 'changed_pages');
    expect(rebaseDraft(draft, prev, structuredClone(prev))).toEqual(draft);
    const saved = { dev: { ui_checks: 'off', subagents: 4 }, merge: { max_tasks: 3 } };
    expect(rebaseDraft(draft, prev, saved)).toEqual({
      dev: { ui_checks: 'changed_pages', subagents: 4 },
      merge: { max_tasks: 3 },
    });
  });

  it('keeps an option set back to the lower layer and one set to null', () => {
    const reset = withValue(prev, 'test', 'may_write_tests', undefined);
    const draft = withValue(reset, 'dev', 'subagents', null);
    expect(diffBuilder(prev, rebaseDraft(draft, prev, prev))).toEqual(diffBuilder(prev, draft));
  });

  it('follows the saved options without edits of its own, and is clean after its own save', () => {
    const saved = { dev: { subagents: 5 } };
    expect(rebaseDraft(prev, prev, saved)).toEqual(saved);
    const draft = withValue(prev, 'dev', 'subagents', 5);
    expect(JSON.stringify(rebaseDraft(draft, prev, draft))).toBe(JSON.stringify(draft));
  });
});
