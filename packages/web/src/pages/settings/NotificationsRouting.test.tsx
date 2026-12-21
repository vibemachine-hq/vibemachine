// Settings › Notifications as one table (VM-1353, VM-1734): rows = events, columns = connected channels — web push,
// built-in channels once set up, a column per notify integration the owner added, by its name — plus anything a row
// still names (struck through when nothing is sent), and the owner-only "approve from here" row.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NOTIFY_EVENTS, type ConfigDocument, type Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import { GLOBAL_CONFIG_KEY, GlobalSettings } from './GlobalSettings.js';

const now = new Date().toISOString();

function doc(routes: Record<string, string[]>, approvals: Record<string, boolean> = {}): ConfigDocument {
  return {
    layer: 'global',
    project_id: null,
    data: {},
    version: 1,
    updated_at: now,
    effective: {},
    explain: [
      ...['webpush', 'ntfy', 'telegram', 'slack'].map((ch) => ({
        path: `notifications.approvals.${ch}`,
        value: approvals[ch] ?? true,
        source: 'default',
        overridden: [],
      })),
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
    health: { state: 'ok', error: null, checked_at: null, since: null, failures: 0 },
    ...o,
  }) as Integration;

function render(d: ConfigDocument, integrations: Integration[] | Error) {
  // A failed query stays failed on mount (no retry would clear it to pending in a server render).
  const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  c.setQueryData(GLOBAL_CONFIG_KEY, d);
  if (integrations instanceof Error)
    c.getQueryCache()
      .build(c, { queryKey: INTEGRATIONS_KEY })
      .setState({ status: 'error', error: integrations, fetchStatus: 'idle', errorUpdatedAt: Date.now() });
  else c.setQueryData(INTEGRATIONS_KEY, integrations);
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
    const html = render(doc({ inbox_blocking: ['webpush', 'ntfy-phone'] }), [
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

  it("the last delivery row shows each channel's; a failed one is named under the table with its error (VM-2188)", () => {
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    const html = render(doc({ inbox_blocking: ['webpush', 'ntfy', 'ntfy-phone', 'pager'] }), [
      row('ntfy', {
        health: {
          state: 'degraded',
          error: '403',
          checked_at: at,
          since: at,
          failures: 1,
          delivery: { at, ok: false, error: 'ntfy answered 403 forbidden' },
        },
      }),
      row('ntfy-phone', {
        health: {
          state: 'ok',
          error: null,
          checked_at: at,
          since: at,
          failures: 0,
          delivery: { at, ok: true, error: null },
        },
      }),
      row('pager'),
    ]);
    const table = html.slice(html.indexOf('aria-label="Notification routing"'));
    expect(table).toContain('Last delivery');
    const cell = (key: string) =>
      (new RegExp(`data-delivery="${key}"[^>]*>(.*?)</td>`).exec(table)?.[1] ?? '').replace(/<[^>]+>/g, '');
    expect(cell('ntfy')).toBe('failed3 min ago');
    expect(cell('ntfy-phone')).toBe('ok3 min ago');
    expect(cell('pager')).toBe('none yet');
    expect(html).toContain('role="alert"');
    expect(html.replace(/<!-- -->/g, '')).toContain(
      'ntfy: the last notification (3 min ago) was not delivered: ntfy answered 403 forbidden. Fix it under',
    );
    expect(html).not.toContain('ntfy-phone: the last notification');
  });

  it('a disabled integration that is still routed keeps its column, struck through', () => {
    const html = render(doc({ run_failed: ['old-pager'] }), [row('old-pager', { enabled: false })]);
    expect(html).toContain('title="Integration old-pager (disabled: nothing is sent)"');
    expect(html).toMatch(/line-through[^"]*">old-pager<\/span>/);
  });

  it('a failed integration lookup says connected channels may be missing and offers a retry (VM-1991)', () => {
    const html = render(doc({ inbox_blocking: ['webpush', 'ntfy'] }), new Error('Forbidden.'));
    expect(html).toContain('Could not load the integrations, so connected channels may be missing below: Forbidden. ');
    expect(html).toMatch(/<button type="button"[^>]*>Retry<\/button>/);
    // What the rows name stays, not struck through: nothing says it is not set up while the lookup failed.
    const table = html.slice(html.indexOf('aria-label="Notification routing"'));
    expect(table).toContain('>ntfy</span>');
    expect(table).not.toContain('not set up');
    // A loaded list has no such line.
    expect(render(doc({ inbox_blocking: ['webpush'] }), [])).not.toContain('Could not load the integrations');
  });

  it('columns are the connected channels; a built-in one not set up shows only while a row names it', () => {
    const table = (h: string) => h.slice(h.indexOf('aria-label="Notification routing"'));
    // Only web push is connected: one column, no Telegram or Discord.
    const bare = table(render(doc({ inbox_blocking: ['webpush'] }), []));
    expect(bare).toContain('>Web push</span>');
    expect(bare).not.toContain('>Telegram</span>');
    expect(bare).not.toContain('>Discord</span>');
    // A set-up Telegram integration gets its column; a row naming Discord without an integration strikes it through.
    const html = table(
      render(doc({ inbox_blocking: ['webpush'], run_failed: ['discord'] }), [
        row('telegram', { provider: 'telegram', source: 'migrated' }),
      ]),
    );
    expect(html).toContain('>Telegram</span>');
    expect(html).toContain('title="Discord (not set up: nothing is sent)"');
  });

  it('the approve-from-here row: a flag per answering built-in column, added integrations follow their provider', () => {
    const html = render(doc({ inbox_blocking: ['webpush', 'ntfy-phone'] }, { webpush: false }), [
      row('ntfy-phone'),
      row('team-discord', { provider: 'discord' }),
    ]);
    const foot = html.slice(html.indexOf('Approve from here'));
    expect(foot).toMatch(/aria-label="Approve from Web push"(?![^>]*checked)/);
    // No built-in ntfy column: the added ntfy integration holds the ntfy flag itself.
    expect(foot).toMatch(/aria-label="Approve from ntfy"[^>]*checked/);
    expect(foot).not.toContain('as ntfy');
    expect(foot).toContain('title="No answer buttons in this channel"');
    // Web push is off, ntfy-phone follows ntfy (on): only it can answer.
    expect(html).toContain('ntfy-phone can answer approvals.');
    // With the built-in ntfy set up too, its column holds the flag and the added one follows it.
    const both = render(doc({ inbox_blocking: ['ntfy-phone'] }), [
      row('ntfy', { source: 'migrated' }),
      row('ntfy-phone'),
    ]);
    const bothFoot = both.slice(both.indexOf('Approve from here'));
    expect(bothFoot.match(/aria-label="Approve from ntfy"/g)).toHaveLength(1);
    expect(bothFoot).toContain('as ntfy');
  });
});
