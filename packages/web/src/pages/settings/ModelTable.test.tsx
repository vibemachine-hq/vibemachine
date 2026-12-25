// The model table in Settings (VM-1676): every mode × provider cell, project overrides; no column in use (VM-1906).
import { DEFAULT_CONFIG } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { cellSetHere, cellSource, MODEL_TABLE_KEYS, MODEL_TABLE_ROWS, ModelTable } from './ModelTable.js';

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
function rows(
  set: Record<string, unknown> = {},
  source: 'global' | 'project' = 'project',
  rules: unknown = DEFAULT_CONFIG.model_policy.rules,
): ConfigRow[] {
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
  out.push({ path: 'model_policy.rules', value: rules, source: 'default', overridden: [] });
  return out;
}

const render = (r: ConfigRow[], layer: 'global' | 'project', e = editing()) =>
  renderToString(
    <StaticRouter location="/">
      <ModelTable rows={r} editing={e} layer={layer} rulesHref="/settings?setting=model_policy.rules" />
    </StaticRouter>,
  );

describe('ModelTable (VM-1676)', () => {
  it('a row per session mode, a model and an effort picker per provider; no column is marked in use', () => {
    expect(MODEL_TABLE_ROWS.map((r) => r.row)).toEqual([
      'dev',
      'research',
      'design',
      'test',
      'merge',
      'controller',
      'chat',
    ]);
    expect(MODEL_TABLE_KEYS).toHaveLength(28);
    const html = render(rows(), 'global');
    for (const path of MODEL_TABLE_KEYS) expect(html).toContain(`data-setting="${path}"`);
    expect(html).toContain('aria-label="Model (dev, Claude)"');
    expect(html).toContain('aria-label="Effort (chat, Codex)"');
    // Codex offers its own efforts (none…ultra), Claude not.
    const codexEffort = html.slice(html.indexOf('data-setting="models.dev.codex.effort"'));
    expect(codexEffort.slice(0, codexEffort.indexOf('</select>'))).toContain('>ultra</option>');
    const claudeEffort = html.slice(html.indexOf('data-setting="models.dev.claude.effort"'));
    expect(claudeEffort.slice(0, claudeEffort.indexOf('</select>'))).not.toContain('>ultra</option>');
    // The provider follows the account (VM-1906): no row has a provider of its own.
    expect(html).not.toContain('>in use<');
    expect(html).toContain('the first usable account by priority decides');
    expect(html).toContain('model rules adjust single runs');
    expect(html).toContain('href="/settings?setting=model_policy.rules"');
    expect(html).not.toContain('data-provenance');
  });

  it('the description of a model is a hover title, a warning stays visible (VM-2775)', () => {
    const html = render(rows({ 'models.chat.claude.model': 'my-own-model' }, 'global'), 'global');
    expect(html).toContain('title="Claude Opus 5.6 · strongest for hard work');
    expect(html).not.toContain('>Claude Opus 5.6 · strongest');
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(html).toContain('Not in the model catalog');
  });

  it('project: the cells this project sets say so with Reset; staged edits count, staged resets not', () => {
    const r = rows({ 'models.dev.codex.model': 'gpt-5.5', 'models.test.claude.effort': 'high' });
    const html = render(r, 'project');
    expect(html.match(/>this project</g)).toHaveLength(2);
    expect(html.match(/title="Reset to the platform value"/g)).toHaveLength(2);
    const devCodex = html.slice(html.indexOf('data-cell="dev.codex"'), html.indexOf('data-row="test"'));
    expect(devCodex).toContain('>this project<');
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
    expect(global.match(/>platform</g)).toHaveLength(1);
    expect(global).not.toContain('title="Reset to the platform value"');
  });

  it('research and design rows under dev: dev task types with the value in effect and its source (VM-1957)', () => {
    const html = render(rows(), 'global');
    const at = (row: string) => html.indexOf(`data-row="${row}"`);
    expect(at('dev')).toBeLessThan(at('research'));
    expect(at('research')).toBeLessThan(at('design'));
    expect(at('design')).toBeLessThan(at('test'));
    const research = html.slice(at('research'), at('design'));
    expect(research).toContain('Research tasks');
    expect(research).toContain('dev task type');
    expect(research).toContain('aria-label="Model (research tasks, Claude)"');
    // The built-in values: Claude opus high, Codex the dev cell.
    const claude = research.slice(
      research.indexOf('data-cell="research.claude"'),
      research.indexOf('data-cell="research.codex"'),
    );
    expect(claude).toContain('data-source="default"');
    // A built-in value says nothing, only one from another layer does (VM-2775).
    expect(html).not.toContain('>built-in<');
    expect(claude).toMatch(/value="claude-opus-5-6"/);
    expect(claude).toMatch(/<option value="high" selected="">/);
    expect(html.slice(at('design'), at('test'))).toContain('Design tasks');
    // Mode rows show no source line.
    expect(html.slice(at('dev'), at('research'))).not.toContain('data-source=');

    // Global layer value seen from the project page: "platform"; a project value: "this project".
    const r = rows({ 'models.research.claude.model': 'claude-sonnet-5-5' }, 'global');
    const project = render(r, 'project');
    const cell = project.slice(
      project.indexOf('data-cell="research.claude"'),
      project.indexOf('data-cell="research.codex"'),
    );
    expect(cell).toContain('data-source="global"');
    expect(cell).toContain('>platform<');
    expect(cell).toMatch(/value="claude-sonnet-5-5"/);
    expect(cellSource(r, editing(), 'project', 'research', 'claude')).toBe('global');
    expect(cellSource(r, editing(), 'project', 'design', 'claude')).toBe('default');
    const own = rows({ 'models.design.codex.effort': 'high' }, 'project');
    expect(cellSource(own, editing(), 'project', 'design', 'codex')).toBe('project');
    const ownHtml = render(own, 'project');
    expect(ownHtml.slice(ownHtml.indexOf('data-cell="design.codex"'))).toMatch(/^[^]*?>this project</);
    // Staged: a set is this layer; a reset of this layer's value falls back to the layer below.
    expect(
      cellSource(
        r,
        editing([['models.design.claude.model', { kind: 'set', value: 'x' }]]),
        'project',
        'design',
        'claude',
      ),
    ).toBe('project');
    expect(
      cellSource(own, editing([['models.design.codex.effort', { kind: 'reset' }]]), 'project', 'design', 'codex'),
    ).toBe('default');
  });

  it('a model rule naming the task type is pointed out on its row (VM-1957)', () => {
    const rule = { when: { types: ['research'] }, set: { model: 'claude-sonnet-5-5' }, reason: 'mine' };
    const html = render(rows({}, 'global', [rule]), 'global');
    const research = html.slice(html.indexOf('data-row="research"'), html.indexOf('data-row="design"'));
    expect(research).toContain('1 model rule for research tasks can change it');
    expect(html.slice(html.indexOf('data-row="design"'), html.indexOf('data-row="test"'))).not.toContain('model rule');
  });
});

describe('ModelTable in simple mode (VM-2206)', () => {
  const both = (r: ConfigRow[], layer: 'global' | 'project' = 'global') =>
    renderBothModes(
      <ModelTable rows={r} editing={editing()} layer={layer} rulesHref="/settings?setting=model_policy.rules" />,
    );
  const moreFold = (html: string) => html.slice(html.indexOf('More kinds of work'));

  it('dev, test and controller; the other kinds in a closed fold; no key, sources or rules footer', () => {
    const { simple, expert } = both(rows({}, 'global', [{ when: { types: ['research'] } }]));
    expect(simple).toContain('Models and thinking depth');
    expect(simple).not.toContain('>models<');
    expect(simple).not.toContain('data-source=');
    expect(simple).not.toContain('Model rules');
    expect(simple).not.toContain('model rule');
    expect(simple).toMatch(/<details data-on-demand="true" class="[^"]*">/);
    expect(simple).toContain('How the columns work');
    const fold = moreFold(simple);
    expect(fold).toContain('More kinds of work');
    for (const r of ['research', 'design', 'merge', 'chat']) expect(fold).toContain(`data-row="${r}"`);
    for (const r of ['dev', 'test', 'controller']) {
      expect(simple).toContain(`data-row="${r}"`);
      expect(fold).not.toContain(`data-row="${r}"`);
    }
    // Expert: as before.
    expect(expert).toContain('Models and effort');
    expect(expert).toContain('>models<');
    expect(expert).toContain('data-source="default"');
    expect(expert).toContain('Model rules');
    expect(expert).not.toContain('<details');
  });

  it('the fold opens by itself when one of its kinds is set at this layer', () => {
    const { simple } = both(rows({ 'models.merge.claude.model': 'claude-sonnet-5-5' }, 'project'), 'project');
    expect(simple).toMatch(
      /<details data-on-demand="true" open=""[^>]*><summary[^>]*><span[^>]*>›<\/span>More kinds of work/,
    );
    expect(both(rows({ 'models.dev.claude.model': 'claude-sonnet-5-5' }, 'project'), 'project').simple).not.toContain(
      'open=""',
    );
  });
});
