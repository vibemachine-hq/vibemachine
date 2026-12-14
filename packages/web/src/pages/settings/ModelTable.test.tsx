// The model table in Settings (VM-1676): every mode × provider cell, the column in use, project overrides.
import { DEFAULT_CONFIG } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { cellSetHere, MODEL_TABLE_KEYS, MODEL_TABLE_ROWS, ModelTable } from './ModelTable.js';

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

/** The effective rows of the table's keys: defaults, with `set` values from the given layer. */
function rows(set: Record<string, unknown> = {}, source: 'global' | 'project' = 'project'): ConfigRow[] {
  const out: ConfigRow[] = MODEL_TABLE_KEYS.map((path) => {
    const [, row, p, f] = path.split('.') as [
      string,
      keyof typeof DEFAULT_CONFIG.models,
      'claude' | 'codex',
      'model' | 'effort',
    ];
    const dflt = DEFAULT_CONFIG.models[row][p][f];
    return path in set
      ? { path, value: set[path], source, overridden: [{ source: 'default', value: dflt }] }
      : { path, value: dflt, source: 'default', overridden: [] };
  });
  out.push(
    { path: 'modes.dev.provider', value: 'claude', source: 'default', overridden: [] },
    { path: 'modes.test.provider', value: 'codex', source: 'project', overridden: [] },
    { path: 'modes.merge.provider', value: 'claude', source: 'default', overridden: [] },
    { path: 'controller.provider', value: 'claude', source: 'default', overridden: [] },
    { path: 'model_policy.rules', value: DEFAULT_CONFIG.model_policy.rules, source: 'default', overridden: [] },
  );
  return out;
}

const render = (r: ConfigRow[], layer: 'global' | 'project', e = editing()) =>
  renderToString(
    <StaticRouter location="/">
      <ModelTable rows={r} editing={e} layer={layer} rulesHref="/settings?setting=model_policy.rules" />
    </StaticRouter>,
  );

describe('ModelTable (VM-1676)', () => {
  it('a row per session mode, a model and an effort picker per provider; the column in use is marked', () => {
    expect(MODEL_TABLE_ROWS.map((r) => r.row)).toEqual(['dev', 'test', 'merge', 'controller', 'chat']);
    expect(MODEL_TABLE_KEYS).toHaveLength(20);
    const html = render(rows(), 'global');
    for (const path of MODEL_TABLE_KEYS) expect(html).toContain(`data-setting="${path}"`);
    expect(html).toContain('aria-label="Model (dev, Claude)"');
    expect(html).toContain('aria-label="Effort (chat, Codex)"');
    // Codex offers its own efforts (none…ultra), Claude not.
    const codexEffort = html.slice(html.indexOf('data-setting="models.dev.codex.effort"'));
    expect(codexEffort.slice(0, codexEffort.indexOf('</select>'))).toContain('>ultra</option>');
    const claudeEffort = html.slice(html.indexOf('data-setting="models.dev.claude.effort"'));
    expect(claudeEffort.slice(0, claudeEffort.indexOf('</select>'))).not.toContain('>ultra</option>');
    // Test runs use codex in these rows, the rest claude: five "in use" marks, test's on its codex cell.
    expect(html.match(/>in use</g)).toHaveLength(5);
    const test = html.slice(html.indexOf('data-cell="test.codex"'), html.indexOf('data-row="merge"'));
    expect(test).toContain('>in use<');
    expect(html).toContain('model rules adjust single runs');
    expect(html).toContain('href="/settings?setting=model_policy.rules"');
    expect(html).not.toContain('overridden here');
  });

  it('project: the cells this project sets say so with Reset; staged edits count, staged resets not', () => {
    const r = rows({ 'models.dev.codex.model': 'gpt-5.5', 'models.test.claude.effort': 'high' });
    const html = render(r, 'project');
    expect(html.match(/overridden here/g)).toHaveLength(2);
    expect(html.match(/title="Reset to inherited"/g)).toHaveLength(2);
    const devCodex = html.slice(html.indexOf('data-cell="dev.codex"'), html.indexOf('data-row="test"'));
    expect(devCodex).toContain('overridden here');
    expect(cellSetHere(r, editing(), 'project', 'dev', 'claude')).toBe(false);
    expect(
      cellSetHere(
        r,
        editing([['models.dev.claude.effort', { kind: 'set', value: 'max' }]]),
        'project',
        'dev',
        'claude',
      ),
    ).toBe(true);
    expect(cellSetHere(r, editing([['models.dev.codex.model', { kind: 'reset' }]]), 'project', 'dev', 'codex')).toBe(
      false,
    );
    // The global page marks what the global layer sets, without Reset.
    const global = render(rows({ 'models.chat.claude.model': 'claude-sonnet-5-5' }, 'global'), 'global');
    expect(global.match(/>set here</g)).toHaveLength(1);
    expect(global).not.toContain('title="Reset to inherited"');
  });
});
