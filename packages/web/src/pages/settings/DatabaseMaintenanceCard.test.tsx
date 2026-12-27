// Settings › Diagnostics › Database and the node page's Set status… (task VM-2835): empty, filled, failed, refused,
// running after a reload.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DbBackupList, DbMaintenanceLast, DbMigrations, Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { UiModeProvider } from '../../ui/simple.js';
import {
  DatabaseMaintenanceCard,
  DB_COPIES_KEY,
  DB_LAST_KEY,
  DB_MIGRATIONS_KEY,
  NodeStatusDialog,
} from './DatabaseMaintenanceCard.js';
import { DiagnosticsSettings } from './DiagnosticsSettings.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const NONE: DbMaintenanceLast = { integrity: null, backup: null, migrations: null, node_status: null, scan: null };
const at = new Date().toISOString();
const ended = <R,>(result: R) => ({ at, ms: 42, error: null, result });
const copy = {
  name: 'vibemachine.db.bak-1',
  path: '/data/backups/vibemachine.db.bak-1',
  bytes: 5 << 20,
  created_at: at,
};
const COPIES: DbBackupList = { dir: '/data/backups', keep: 10, items: [] };
const migration = { tag: '0001_a', when: 1, applied: true, out_of_order: false };
const APPLIED: DbMigrations = { migrations: [migration], pending: [], unknown: 0 };

function render(
  el: React.ReactElement,
  {
    scope = 'owner',
    mode = 'expert' as 'expert' | 'simple',
    last = undefined as DbMaintenanceLast | undefined,
    copies = COPIES as DbBackupList | undefined,
    migrations = APPLIED as DbMigrations | undefined,
    error = undefined as Error | undefined,
  } = {},
) {
  // The first render shows a stored error instead of the loading state of a new try.
  const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  c.setQueryData(ME_KEY, { authenticated: true, scope });
  if (last) c.setQueryData(DB_LAST_KEY, last);
  if (copies) c.setQueryData(DB_COPIES_KEY, copies);
  if (migrations) c.setQueryData(DB_MIGRATIONS_KEY, migrations);
  if (error)
    c.getQueryCache()
      .build<DbMaintenanceLast, Error>(c, { queryKey: DB_LAST_KEY })
      .setState({ status: 'error', error, errorUpdateCount: 1, fetchStatus: 'idle' });
  const html = renderToString(
    <QueryClientProvider client={c}>
      <UiModeProvider mode={mode}>
        <StaticRouter location="/settings/diagnostics">{el}</StaticRouter>
      </UiModeProvider>
    </QueryClientProvider>,
  );
  return html.replaceAll('<!-- -->', '');
}
/** Whether the button with this text is disabled; throws when it is not there. */
function disabled(html: string, text: string): boolean {
  const tag = [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find((m) => m[2] === text);
  if (!tag) throw new Error(`no button ${text}`);
  return / disabled=/.test(tag[1]!);
}

afterEach(() => vi.unstubAllGlobals());

describe('DatabaseMaintenanceCard', () => {
  it('nothing run yet: the actions, no copies, nothing to apply', () => {
    const html = render(<DatabaseMaintenanceCard />, { last: NONE });
    for (const b of ['Check integrity', 'Copy now', 'Scan for secrets', 'SQL…'])
      expect(disabled(html, b), b).toBe(false);
    expect(html).toContain('No copies yet.');
    expect(html).toContain('All 1 migrations of this version are applied.');
    expect(html).not.toContain('Apply…');
  });

  it('filled: results, copies with an unusable one marked, pending migrations that name the copy', () => {
    const html = render(<DatabaseMaintenanceCard />, {
      last: {
        integrity: ended({
          ok: false,
          integrity: ['Page 7: never used'],
          foreign_keys: [{ table: 'tasks', rowid: 3, parent: 'projects' }],
        }),
        backup: ended(copy),
        migrations: null,
        node_status: ended({ ok: true as const, what: 'node deck: status draining → ready (stuck)', backup: copy }),
        scan: ended({
          tables: 70,
          values: 1234,
          findings: [
            { table: 'events', column: 'summary', rows: 2, expected: false },
            { table: 'secrets', column: 'value', rows: 9, expected: true },
          ],
        }),
      },
      copies: { ...COPIES, items: [copy, { ...copy, name: 'bad', path: '/data/backups/bad', bytes: 0 }] },
      migrations: {
        migrations: [migration, { tag: '0002_b', when: 2, applied: false, out_of_order: true }],
        pending: ['0002_b'],
        unknown: 1,
      },
    });
    expect(html).toContain('2 problems found.');
    expect(html).toContain('Page 7: never used');
    expect(html).toContain('tasks row 3 points at a missing row of projects');
    expect(html).toContain('Copied to vibemachine.db.bak-1 (5.0 MB).');
    expect(html.match(/empty, not usable/g)).toHaveLength(1);
    expect(html).toContain(
      '1 migration of this version not applied. A copy of the database is taken first, into /data',
    );
    expect(html).toContain('0002_b');
    expect(html).toContain('skipped: a newer one is applied');
    expect(html).toContain('unknown to this version');
    expect(disabled(html, 'Apply…')).toBe(false);
    expect(html).toContain('table events, column summary');
    expect(html).toContain('1 column in tables that hold credentials by design');
    expect(html).toContain('node deck: status draining → ready (stuck)');
    expect(html).toContain('/data/backups/vibemachine.db.bak-1');
  });

  it('an action that failed says why', () => {
    const html = render(<DatabaseMaintenanceCard />, {
      last: { ...NONE, backup: { at, ms: 3, error: 'database or disk is full', result: null } },
    });
    expect(html).toContain('Failed: database or disk is full');
    expect(disabled(html, 'Copy now')).toBe(false);
  });

  it('earlier results that cannot be read leave the actions usable', () => {
    const html = render(<DatabaseMaintenanceCard />, { error: new ApiError(500, 'internal', 'boom') });
    expect(html).toContain('Earlier results could not be read');
    expect(disabled(html, 'Check integrity')).toBe(false);
  });

  it.each([
    ['another scope', { scope: 'controller:global', last: NONE }],
    ['a 403', { error: new ApiError(403, 'forbidden', 'no') }],
  ])('refused (%s): every action disabled with the reason, no copies', (_, opts) => {
    const html = render(<DatabaseMaintenanceCard />, { ...opts, copies: { ...COPIES, items: [copy] } });
    for (const b of ['Check integrity', 'Copy now', 'Apply…', 'Scan for secrets', 'SQL…'])
      expect(disabled(html, b), b).toBe(true);
    expect(html).toContain(NOT_ALLOWED);
    expect(html).not.toContain(copy.path);
  });

  it('a master without a database file takes no copy', () => {
    const html = render(<DatabaseMaintenanceCard />, { last: NONE, copies: { ...COPIES, dir: '' } });
    expect(html).toContain('no database file to copy');
    expect(disabled(html, 'Copy now')).toBe(true);
  });

  it('reloaded while a check runs: shows it until the master answers', () => {
    const mark = JSON.stringify({ action: 'integrity', at: Date.now() - 5000 });
    vi.stubGlobal('sessionStorage', { getItem: () => mark, setItem: () => {}, removeItem: () => {} });
    const running = render(<DatabaseMaintenanceCard />);
    expect(running).toMatch(/Checking… [56] s/);
    expect(disabled(running, 'Copy now')).toBe(true);
    const done = render(<DatabaseMaintenanceCard />, {
      last: { ...NONE, integrity: ended({ ok: true, integrity: [], foreign_keys: [] }) },
    });
    expect(done).toContain('No problems found.');
    expect(done).not.toContain('Checking…');
  });

  it('Diagnostics has it in expert mode only', () => {
    expect(render(<DiagnosticsSettings />, { last: NONE })).toContain('Check integrity');
    expect(render(<DiagnosticsSettings />, { last: NONE, mode: 'simple' })).not.toContain('Check integrity');
  });
});

describe('NodeStatusDialog', () => {
  const node = { id: 'N1', name: 'deck', status: 'draining' } as Node;
  it('says a copy is taken first and needs a reason', () => {
    const html = render(<NodeStatusDialog node={node} onClose={() => {}} />);
    expect(html).toContain('it is “draining” now');
    expect(html).toContain('A copy of the database is taken first');
    expect(disabled(html, 'Copy and set status')).toBe(true);
    expect(html).not.toContain(NOT_ALLOWED);
  });
  it('refused: the reason in sight', () => {
    expect(render(<NodeStatusDialog node={node} onClose={() => {}} />, { scope: 'controller:global' })).toContain(
      NOT_ALLOWED,
    );
  });
});
