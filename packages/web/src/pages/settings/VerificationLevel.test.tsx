// Verification level in Settings › Work cycle (VM-1756): three levels with one line each, the level's exceptions with
// where they are set, a staged level read back, the details as the page's rows.
import { VERIFICATION_KEYS, VERIFICATION_PRESETS } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { levelOf, levelValue, VerificationLevelCard, verificationRows } from './VerificationLevel.js';

const editing = (pending: [string, PendingEdit][] = []): ConfigEditing => ({
  pending: new Map(pending),
  selected: null,
  select: () => undefined,
  edit: () => undefined,
  undo: () => undefined,
  discard: () => undefined,
  submit: () => undefined,
  saving: false,
  error: null,
  invalid: false,
  fieldErrors: new Map(),
});

const DETAILS: Record<string, unknown> = {
  'prompt_builder.dev.subagents': null,
  'prompt_builder.test.focus': [],
  'merge.pre_gate.commands': [],
  'merge.pre_gate.shared_paths': [],
};

/** Rows as the master's explain gives them for an effective `level` with `set` values of layers. */
const rows = (
  level: keyof typeof VERIFICATION_PRESETS = 'standard',
  set: Record<string, { value: unknown; source: ConfigRow['source'] }> = {},
): ConfigRow[] => [
  { path: 'cycle.max_hours', value: 4, source: 'default', overridden: [] },
  {
    path: 'verification.level',
    value: level,
    source: level === 'standard' ? 'default' : 'project',
    overridden: [],
  },
  ...Object.entries({ ...VERIFICATION_PRESETS[level], ...DETAILS }).map(([path, value]) => ({
    path,
    value: set[path]?.value ?? value,
    source: set[path]?.source ?? ('default' as const),
    overridden: [],
  })),
];

const render = (r: ConfigRow[], e = editing(), open = false, layer: 'global' | 'project' = 'project') =>
  renderToString(
    <VerificationLevelCard
      rows={r}
      editing={e}
      layer={layer}
      open={open}
      details={(list) => (
        <ul>
          {list.map((x) => (
            <li key={x.path} data-setting={x.path} />
          ))}
        </ul>
      )}
    />,
  );
const checked = (html: string) => [...html.matchAll(/aria-checked="true" data-level="([a-z]+)"/g)].map((m) => m[1]);

describe('VerificationLevelCard (VM-1756)', () => {
  it('three levels with one line each; the defaults are standard without exceptions', () => {
    const html = render(rows());
    expect([...html.matchAll(/role="radio"/g)]).toHaveLength(3);
    expect(checked(html)).toEqual(['standard']);
    expect(html).toContain('Quick');
    expect(html).toContain('Thorough');
    expect(html).toContain('full quality gate including e2e');
    expect(html).not.toContain('verification-exceptions');
  });

  it('a value a layer sets is an exception, with its value, the level’s and where it is set', () => {
    const html = render(
      rows('quick', {
        'prompt_builder.dev.ui_checks': { value: 'changed_pages', source: 'project' },
        require_test_verification: { value: false, source: 'global' },
      }),
    );
    expect(checked(html)).toEqual(['quick']);
    expect(html).toContain('2 exceptions to Quick');
    expect(html).toContain('data-exception="prompt_builder.dev.ui_checks"');
    expect(html).toContain('set here');
    expect(html).toContain('from the platform');
    // Only this page's own exceptions can be cleared here.
    expect(html).toContain('Clear this project’s exceptions');
  });

  it('a value a layer sets equal to the level is no exception', () => {
    const html = render(
      rows('standard', { 'prompt_builder.dev.verification': { value: 'targeted', source: 'project' } }),
    );
    expect(html).not.toContain('verification-exceptions');
  });

  it('a staged level is read back: unset keys take its preset, set ones stay exceptions', () => {
    const r = rows('standard', { 'prompt_builder.dev.verification': { value: 'targeted', source: 'project' } });
    const e = editing([['verification.level', { kind: 'set', value: 'thorough' }]]);
    expect(levelOf(r, e)).toBe('thorough');
    expect(levelValue(r, e, 'thorough', 'merge.pre_gate.max_packages')).toBe(3);
    expect(levelValue(r, e, 'thorough', 'prompt_builder.dev.verification')).toBe('targeted');
    const html = render(r, e);
    expect(checked(html)).toEqual(['thorough']);
    expect(html).toContain('unsaved');
    expect(html).toContain('1 exception to Thorough');
  });

  it('the details list every key the level covers, the level itself left out', () => {
    expect(verificationRows(rows()).map((r) => r.path)).toEqual(
      VERIFICATION_KEYS.filter((k) => k !== 'verification.level'),
    );
    const closed = render(rows());
    expect(closed).not.toContain('data-setting=');
    const open = render(rows(), editing(), true);
    expect(open).toContain('data-setting="merge.pre_gate.commands"');
    expect(open).not.toContain('data-setting="verification.level"');
  });
});
