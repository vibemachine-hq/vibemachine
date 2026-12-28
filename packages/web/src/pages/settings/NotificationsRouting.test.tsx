// Settings › Notifications as one table (VM-1353, VM-1734): rows = events, columns = connected channels — web push,
// built-in channels once set up, a column per notify integration the owner added, by its name — plus anything a row
// still names (struck through when nothing is sent), and the owner-only "approve from here" row.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NOTIFY_EVENTS, type ConfigDocument, type Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import { renderBothModes } from '../../ui/renderModes.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { rowsOf, type PendingEdit } from '../../ui/config.js';
import { ConfigGroup, GlobalSettings } from './GlobalSettings.js';
import { NotificationsLine, NotificationTableCard, tablePlacement } from './NotificationsSettings.js';
import { GLOBAL_CONFIG_KEY } from './globalConfig.js';

const noEditing: ConfigEditing = {
  pending: new Map(),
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
};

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

describe('NotificationTableCard in simple mode (VM-2206)', () => {
  const both = (routes: Record<string, string[]>, approvals: Record<string, boolean> = {}) => {
    const r = rowsOf(doc(routes, approvals));
    return renderBothModes(<NotificationTableCard rows={r} editing={noEditing} />, {
      seed: (c) => c.setQueryData(INTEGRATIONS_KEY, []),
    });
  };
  const events = (html: string) =>
    [...html.matchAll(/data-setting="notifications\.routes\.([a-z_]+)"/g)].map((m) => m[1]);
  const main = (html: string) => html.slice(0, Math.max(0, html.indexOf('More events')) || html.length);

  it('six events in the table; the others and Approve from here behind a closed "More events"; no how-it-works note', () => {
    const { simple, expert } = both({ inbox_blocking: ['webpush'] }, { webpush: false, ntfy: false });
    expect(events(main(simple))).toEqual([
      'inbox_blocking',
      'inbox_approval',
      'inbox_question',
      'run_failed',
      'account_limit',
      'digest',
    ]);
    const fold = simple.slice(simple.indexOf('More events'));
    expect(events(fold)).toEqual(['inbox_assumption', 'milestone_done', 'node_offline', 'health']);
    expect(fold).toContain('Approve from here');
    expect(main(simple)).not.toContain('Approve from here');
    expect(simple).not.toContain('A channel is on where a row ticks it');
    // Expert: as before.
    expect(events(expert)).toEqual([...NOTIFY_EVENTS]);
    expect(expert).not.toContain('More events');
    expect(expert).toContain('A channel is on where a row ticks it');
  });

  it('a ticked on-demand event and approvals in use stay in the table', () => {
    const { simple } = both({ node_offline: ['webpush'] }, { webpush: true });
    expect(events(main(simple))).toContain('node_offline');
    expect(main(simple)).toContain('Approve from here');
    expect(events(simple.slice(simple.indexOf('More events')))).not.toContain('node_offline');
  });

  it('the lists keep their order while the page is edited; a save or the next visit sorts anew (VM-2729)', () => {
    const tick = new Map<string, PendingEdit>([
      ['notifications.routes.node_offline', { kind: 'set', value: ['webpush'] }],
    ]);
    const before = rowsOf(doc({}));
    const opened = tablePlacement(null, before, new Map());
    expect(tablePlacement(opened, before, tick)).toBe(opened);
    // A refetch with the same values is no save.
    expect(tablePlacement(opened, rowsOf(doc({})), tick)).toBe(opened);
    const saved = tablePlacement(opened, rowsOf(doc({ node_offline: ['webpush'] })), new Map());
    expect(saved).not.toBe(opened);
    // The next visit with the tick still unsaved lists it as in use.
    expect(tablePlacement(null, before, tick).pending).toBe(tick);
    const { simple } = renderBothModes(
      <NotificationTableCard rows={before} editing={{ ...noEditing, pending: tick }} />,
      {
        seed: (c) => c.setQueryData(INTEGRATIONS_KEY, []),
      },
    );
    expect(events(main(simple))).toContain('node_offline');
  });
});

describe('the Notifications line of Settings › General (VM-2804)', () => {
  const line = (routes: Record<string, string[]>, integrations: Integration[]) => {
    const { expert } = renderBothModes(<NotificationsLine rows={rowsOf(doc(routes))} editing={noEditing} />, {
      seed: (c) => c.setQueryData(INTEGRATIONS_KEY, integrations),
    });
    expect(expert).toContain('href="/settings/notifications"');
    return expert.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '');
  };

  it('names the channels an event is ticked for and that are set up', () => {
    const ntfy = row('ntfy', { source: 'migrated' });
    expect(line({ run_failed: ['webpush'], digest: ['ntfy'] }, [ntfy])).toContain('Notifications: web push and ntfy');
    // Set up but ticked nowhere, or ticked but not set up: nothing is sent through it.
    expect(line({ run_failed: ['webpush'] }, [ntfy])).toContain('Notifications: web pushChange');
    expect(line({ run_failed: ['webpush', 'telegram'] }, [])).toContain('Notifications: web pushChange');
    expect(line({}, [ntfy])).toContain('Notifications: nothing is sent');
  });
});

describe('Reports and alerts (VM-2804)', () => {
  it('no Explain card beside the settings', () => {
    const { expert } = renderBothModes(
      <ConfigGroup rows={rowsOf(doc({}))} editing={noEditing} keyName="notifications" title="Reports and alerts" />,
    );
    expect(expert).toContain('Reports and alerts');
    expect(expert).not.toContain('Select a key to see');
    expect(expert).not.toContain('Global overrides apply');
  });
});
