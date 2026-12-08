// Settings › Notifications routing (VM-1353): a column per notify integration the owner added, by its name, beside
// the built-in channels; a disabled one keeps its column only while it is still routed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NOTIFY_EVENTS, type ConfigDocument, type Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import { GLOBAL_CONFIG_KEY, GlobalSettings } from './GlobalSettings.js';

const now = new Date().toISOString();

function doc(channels: string[], routes: Record<string, string[]>): ConfigDocument {
  return {
    layer: 'global',
    project_id: null,
    data: {},
    version: 1,
    updated_at: now,
    effective: {},
    explain: [
      { path: 'notifications.channels', value: channels, source: 'global', overridden: [] },
      ...NOTIFY_EVENTS.map((e) => ({
        path: `notifications.routes.${e}`,
        value: routes[e] ?? [],
        source: 'default',
        overridden: [],
      })),
    ],
  } as unknown as ConfigDocument;
}

const row = (name: string, o: Partial<Integration> = {}) =>
  ({
    id: `id-${name}`,
    name,
    provider: 'ntfy',
    kinds: ['notify'],
    source: 'owner',
    enabled: true,
    ...o,
  }) as Integration;

function render(d: ConfigDocument, integrations: Integration[]) {
  const c = new QueryClient();
  c.setQueryData(GLOBAL_CONFIG_KEY, d);
  c.setQueryData(INTEGRATIONS_KEY, integrations);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/settings/notifications">
        <Routes>
          <Route path="/settings/*" element={<GlobalSettings />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('notification routing by integration name (VM-1353)', () => {
  it('adds a column per added notify integration; mirrored rows stay their channel; routed cells are checked', () => {
    const html = render(doc(['webpush', 'ntfy-phone'], { inbox_blocking: ['webpush', 'ntfy-phone'] }), [
      row('ntfy-phone'),
      row('a-very-long-notify-integration-name-for-the-pager'),
      row('ntfy', { source: 'migrated' }),
      row('old-pager', { enabled: false }),
      row('registry', { kinds: ['registry'] }),
    ]);
    const table = html.slice(html.indexOf('aria-label="Notification routing"'));
    expect(table).toContain('>ntfy-phone</span>');
    expect(table).toContain('title="Integration a-very-long-notify-integration-name-for-the-pager"');
    // A disabled one that nothing routes: no column; a mirrored row is the built-in ntfy column; other kinds none.
    expect(table).not.toContain('old-pager');
    expect(table).not.toContain('Integration ntfy"');
    expect(table).not.toContain('registry');
    const cell = /aria-label="[^"]*: ntfy-phone"[^>]*>/g;
    const cells = table.match(cell) ?? [];
    expect(cells).toHaveLength(NOTIFY_EVENTS.length);
    expect(cells.filter((c) => c.includes('checked'))).toHaveLength(1);
  });

  it('a disabled integration that is still routed keeps its column, struck through', () => {
    const html = render(doc(['webpush'], { run_failed: ['old-pager'] }), [row('old-pager', { enabled: false })]);
    expect(html).toContain('title="Integration old-pager (disabled: nothing is sent)"');
    expect(html).toMatch(/line-through[^"]*">old-pager<\/span>/);
  });
});
