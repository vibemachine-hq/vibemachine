// Accounts (task 71): pool order, usage windows with resets, nodes/projects, on-limit policy.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, UsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { ACCOUNTS_KEYS, AccountsPage, WINDOW_MS, moveName, poolOrder, windowUsage } from './AccountsPage.js';
import { NODES_KEYS } from './NodesPage.js';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const win = (start: string | null, over: Partial<UsageWindow> = {}): UsageWindow => ({
  window_start: start,
  input: 40_000,
  output: 10_000,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.75,
  runs: 3,
  ...over,
});

const account = (over: Partial<Account>): Account =>
  ({
    id: '01A1',
    version: 1,
    provider: 'claude',
    name: 'claude-main',
    kind: 'subscription',
    nodes: ['01N1'],
    priority: 0,
    state: 'ok',
    limited_until: null,
    usage_windows: { five_hour: win(iso(3_600_000)), weekly: win(iso(2 * 86_400_000), { input: 900_000 }) },
    allowed_projects: [],
    secret: null,
    state_reason: null,
    node_states: {},
    ...over,
  }) as Account;

function render(fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/accounts">
        <AccountsPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('accounts helpers', () => {
  it('windows: tokens and reset time while live, empty once elapsed', () => {
    const start = iso(60 * 60_000);
    const live = windowUsage(win(start), WINDOW_MS.five_hour, NOW);
    expect(live.tokens).toBe(50_000);
    expect(live.runs).toBe(3);
    expect(live.resetAt).toBe(new Date(Date.parse(start) + 5 * 3_600_000).toISOString());
    expect(windowUsage(win(iso(6 * 3_600_000)), WINDOW_MS.five_hour, NOW)).toMatchObject({ tokens: 0, resetAt: null });
    expect(windowUsage(win(iso(6 * 3_600_000)), WINDOW_MS.weekly, NOW).tokens).toBe(50_000);
    expect(windowUsage(win(null), WINDOW_MS.weekly, NOW).runs).toBe(0);
  });

  it('pool order: account_order names first, then priority, then name', () => {
    const accts = [
      { name: 'b', priority: 1 },
      { name: 'a', priority: 1 },
      { name: 'c', priority: 0 },
      { name: 'z', priority: 5 },
    ];
    expect(poolOrder(accts, []).map((a) => a.name)).toEqual(['c', 'a', 'b', 'z']);
    expect(poolOrder(accts, ['z', 'b']).map((a) => a.name)).toEqual(['z', 'b', 'c', 'a']);
  });

  it('moving an account up or down', () => {
    expect(moveName(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveName(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    const same = ['a', 'b'];
    expect(moveName(same, 'a', -1)).toBe(same);
    expect(moveName(same, 'x', 1)).toBe(same);
  });
});

describe('AccountsPage (task 71)', () => {
  it('renders the pool in selection order with windows, nodes, projects and the on-limit policy', () => {
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(NODES_KEYS.list, [{ id: '01N1', name: 'pi5' }]);
      c.setQueryData(ACCOUNTS_KEYS.config, {
        layer: 'global',
        project_id: null,
        data: {},
        version: 3,
        updated_at: null,
        effective: {
          limits: {
            on_limit: 'fallback',
            fallback: { dev: 'codex', test: 'none' },
            wait: { max_hours: 6, then: 'ask' },
            account_order: ['codex-main'],
          },
        },
      });
      c.setQueryData(ACCOUNTS_KEYS.list, [
        account({}),
        account({
          id: '01A2',
          name: 'codex-main',
          provider: 'codex',
          priority: 9,
          state: 'limited',
          limited_until: new Date(NOW + 3_600_000).toISOString(),
          allowed_projects: ['P1'],
          node_states: {
            '01N1': { state: 'invalid', reason: 'refresh token used', invalid_at: iso(1000), last_ok_at: null },
          },
        }),
      ]);
    });
    // codex-main is first (named in account_order) despite its priority.
    expect(html.indexOf('codex-main')).toBeLessThan(html.indexOf('claude-main'));
    expect(html).toContain('>limited<');
    expect(html).toContain('until ');
    expect(html).toContain('50k');
    expect(html).toContain('910k');
    expect(html).toContain('resets ');
    expect(html).toContain('pi5');
    expect(html).toContain('refresh token used');
    expect(html).toContain('Shop');
    expect(html).toContain('>all<');
    expect(html).toContain('aria-label="Move codex-main up"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>fallback</);
    expect(html).toContain('dev → codex');
    expect(html).toContain('up to 6 h, then ask');
  });

  it('empty pool says how to add an account', () => {
    const html = render((c) => c.setQueryData(ACCOUNTS_KEYS.list, []));
    expect(html).toContain('No provider account yet');
  });
});
