// The Advanced view over every setting (VM-2780): the list of groups, the order of How agents work and the context
// limits as one table.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { settingsIndex } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { ContextLimitsTable } from './ContextLimits.js';
import { GeneralSettings } from './GeneralSettings.js';

const rows = settingsIndex().map((e): ConfigRow => ({
  path: e.path,
  value: e.default,
  source: 'default',
  overridden: [],
}));
const editing = (pending: [string, PendingEdit][] = []) =>
  ({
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
  }) as ConfigEditing;

const page = (url: string) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <GeneralSettings rows={rows} editing={editing()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('Settings, Advanced (VM-2780)', () => {
  it('starts with a link to each group; Basic has no such list', () => {
    const html = page('/settings?advanced=1');
    const nav = html.slice(html.indexOf('aria-label="Groups of settings"')).split('</nav>')[0]!;
    for (const g of ['agents', 'limits', 'retention', 'advanced']) {
      expect(nav).toContain(`group=${g}"`);
      expect(html).toContain(`id="group-${g}"`);
    }
    expect(page('/settings')).not.toContain('aria-label="Groups of settings"');
  });

  it('How agents work leads with the model table; conditions in words, one editor per key', () => {
    const html = page('/settings?advanced=1');
    const order = ['models', 'policy', 'context', 'task_types'].map((s) => html.indexOf(`data-subgroup="${s}"`));
    expect(order[0]).toBeGreaterThan(0);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.split('data-testid="model-table"')).toHaveLength(2);
    expect(html.indexOf('data-testid="model-table"')).toBeLessThan(order[1]!);
    expect(html).toContain('dev runs, from the 3rd attempt');
    // One editor per key, and no raw kind in a label.
    expect(html.split('data-setting="context_limits.dev.warn"')).toHaveLength(2);
    expect(html).not.toContain('(global_controller)');
  });

  it('context limits: a row per kind of session, values with separators, own values with Reset, staged with Undo', () => {
    const table = (r: ConfigRow[], pending: [string, PendingEdit][] = []) =>
      renderToString(<ContextLimitsTable rows={r} editing={editing(pending)} layer="project" />);
    const plain = table(rows);
    expect(plain.split('data-row=')).toHaveLength(7);
    expect(plain).toContain('value="300,000"');
    expect(plain).not.toMatch(/Reset|Undo/);
    const own = rows.map((r) =>
      r.path === 'context_limits.dev.warn' ? { ...r, value: '40%', source: 'project' as const } : r,
    );
    expect(table(own)).toContain('overridden here');
    expect(table(own)).toContain('aria-label="Reset Dev runs"');
    const bad = table(rows, [['context_limits.dev.critical', { kind: 'set', value: 5, invalid: 'at least 1000' }]]);
    expect(bad).toContain('aria-label="Undo Dev runs"');
    expect(bad).toContain('at least 1000');
  });
});
