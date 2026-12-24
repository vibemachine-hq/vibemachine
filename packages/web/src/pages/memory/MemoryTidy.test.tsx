// Tidying the memory (task VM-2837): "Replaces…" and "Clean up…" empty, filled, refused and failed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Memory, MemoryPruneResult, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { UiModeProvider } from '../../ui/simple.js';
import { FormFields } from './MemoryPage.js';
import { CleanUpDialog, NOT_ALLOWED, ReplacesDialog } from './MemoryTidy.js';
import { candidatesKey, type CleanUp, cleanUpBody, cleanUpKey, formOf } from './model.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop' } as Project;
const now = new Date().toISOString();
const entry = (id: string, over: Partial<Memory> = {}) =>
  ({ id, kind: 'decision', title: `Entry ${id}`, created_at: now, superseded_by: null, ...over }) as Memory;

function render(
  el: React.ReactElement,
  {
    scope = 'owner',
    mode = 'expert' as 'expert' | 'simple',
    key = [] as readonly unknown[],
    data = undefined as unknown,
    error = undefined as Error | undefined,
  } = {},
) {
  const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  c.setQueryData(ME_KEY, { authenticated: true, scope });
  if (data) c.setQueryData(key, data);
  if (error)
    c.getQueryCache()
      .build<unknown, Error>(c, { queryKey: key })
      .setState({ status: 'error', error, errorUpdateCount: 1, fetchStatus: 'idle' });
  return renderToString(
    <QueryClientProvider client={c}>
      <UiModeProvider mode={mode}>
        <StaticRouter location="/projects/shop/memory">{el}</StaticRouter>
      </UiModeProvider>
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '');
}
const disabled = (html: string, text: string) =>
  / disabled=/.test([...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find((m) => m[2] === text)![1]!);

describe('Replaces…', () => {
  const dialog = <ReplacesDialog memory={entry('A')} project={project} onClose={() => {}} />;
  const key = candidatesKey('P1', 'decision', '');
  it('offers other current entries, never itself, the state or one already replaced', () => {
    const items = [entry('A'), entry('B'), entry('C', { superseded_by: 'B' }), entry('S', { kind: 'state' })];
    const html = render(dialog, { key, data: { items } });
    expect(html.match(/aria-label="Replace Entry [A-Z]"/g)).toEqual(['aria-label="Replace Entry B"']);
    expect(disabled(html, 'Replace')).toBe(true);
  });
  it('empty, failed and refused say so', () => {
    expect(render(dialog, { key, data: { items: [entry('A')] } })).toContain('No other current decision.');
    expect(render(dialog, { key, error: new ApiError(500, 'internal', 'boom') })).toContain('role="alert"');
    const html = render(dialog, { key, data: { items: [entry('B')] }, scope: 'controller:P1' });
    expect(html).toContain(NOT_ALLOWED);
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
  });
});

describe('Clean up…', () => {
  const choice: CleanUp = { kind: 'decision', days: '30', retired: true };
  const dialog = (c = choice) => <CleanUpDialog project={project} onClose={() => {}} initial={c} />;
  const key = cleanUpKey('P1', cleanUpBody(choice));
  const found = (count: number, listed: number): MemoryPruneResult => ({
    dry_run: true,
    count,
    items: Array.from({ length: listed }, (_, i) => ({
      id: `E${i}`,
      kind: 'decision',
      title: `Old ${i}`,
      created_at: now,
      retired: true,
    })),
  });
  it('lists what it deletes and says how many are not listed', () => {
    const html = render(dialog(), { key, data: found(2, 2) });
    expect(html).toContain('Old 0');
    expect(html).toContain('Old 1');
    expect(html).toContain('Delete 2 entries');
    expect(html).not.toContain('are listed');
    expect(render(dialog(), { key, data: found(130, 100) })).toContain('The newest 100 are listed, 30 older ones');
  });
  it('nothing found, not looked yet, wrong days and a failure leave nothing to delete', () => {
    const none = render(dialog(), { key, data: found(0, 0) });
    expect(none).toContain('Nothing to delete');
    expect(disabled(none, 'Delete')).toBe(true);
    const looking = render(dialog());
    expect(looking).toContain('Looking for entries…');
    expect(disabled(looking, 'Delete')).toBe(true);
    const wrong = render(dialog({ ...choice, days: '0' }), { key, data: found(2, 2) });
    expect(wrong).toContain('from 1 to 3650');
    expect(disabled(wrong, 'Delete')).toBe(true);
    const failed = render(dialog(), { key, error: new ApiError(500, 'internal', 'boom') });
    expect(failed).toContain('role="alert"');
    expect(disabled(failed, 'Delete')).toBe(true);
  });
  it('refused: the reason, no list, no deletion', () => {
    const html = render(dialog(), { key, data: found(2, 2), scope: 'controller:P1' });
    expect(html).toContain(NOT_ALLOWED);
    expect(html).not.toContain('Old 0');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Delete 2 entries/);
  });
});

describe('More options of the form', () => {
  const fields = (form = formOf(null)) => <FormFields form={form} set={() => {}} withKind project={project} />;
  it('lane and task in expert mode only, the date in both; folded until something is set', () => {
    const expert = render(fields());
    for (const l of ['Valid until', 'Valid until task', 'Lane']) expect(expert).toContain(`aria-label="${l}"`);
    expect(expert).not.toMatch(/<details[^>]* open/);
    const simple = render(fields(), { mode: 'simple' });
    expect(simple).toContain('aria-label="Valid until"');
    expect(simple).not.toContain('aria-label="Lane"');
    expect(render(fields({ ...formOf(null), until: '2026-12-31' }))).toMatch(/<details[^>]* open/);
  });
});
