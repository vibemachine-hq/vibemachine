// Usage page account section (task VM-1008): windows with use, resets, capacity and forecast, plan and limit state,
// and the history chart with the limited periods — rendered from a fixture report.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AccountUsage, AccountUsageReport, AccountUsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  accountUsageKey,
  AccountsSection,
  forecastText,
  limitBands,
  linePaths,
  minutesLabel,
} from './AccountsSection.js';

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const win = (over: Partial<AccountUsageWindow>): AccountUsageWindow => ({
  key: 'five_hour',
  utilization: 0.42,
  resets_at: iso(NOW + 2 * 3_600_000),
  status: 'allowed',
  used_usd: 3.2,
  capacity_usd: 7.6,
  forecast: { exhaust_at: iso(NOW + 5 * 3_600_000), resets_first: true },
  ...over,
});
const account = (over: Partial<AccountUsage>): AccountUsage => ({
  id: '01JACC0000000000000000000A',
  name: 'claude-main',
  provider: 'claude',
  kind: 'subscription',
  color: 0,
  state: 'ok',
  enabled: true,
  plan: 'max_20x',
  plan_source: 'provider',
  limited_until: null,
  limits_at: iso(NOW - 60_000),
  windows: [
    win({}),
    win({ key: 'weekly', utilization: 0.93, forecast: { exhaust_at: iso(NOW + 30 * 60_000), resets_first: false } }),
  ],
  history: [
    { at: iso(NOW - 2 * 3_600_000), five_hour: 0.1, weekly: 0.8, limited_min: 0 },
    { at: iso(NOW - 3_600_000), five_hour: null, weekly: 0.85, limited_min: 15 },
    { at: iso(NOW), five_hour: 0.42, weekly: 0.93, limited_min: 0 },
  ],
  limited_min: 15,
  ...over,
});

function render(report: AccountUsageReport | undefined) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (report) qc.setQueryData(accountUsageKey({ range: '24h' }), report);
  return renderToString(
    <QueryClientProvider client={qc}>
      <AccountsSection query={{ range: '24h' }} />
    </QueryClientProvider>,
  );
}

describe('Usage page accounts (VM-1008)', () => {
  it('shows each window with use, reset, cost, capacity and forecast; plan; history with limited periods', () => {
    const html = render({
      range: '24h',
      since: iso(NOW - 86_400_000),
      until: iso(NOW),
      step_s: 900,
      accounts: [
        account({}),
        account({
          id: '01JACC0000000000000000000B',
          name: 'codex-b',
          provider: 'codex',
          plan: null,
          plan_source: null,
          limited_until: iso(NOW + 3_600_000),
          windows: [
            win({ utilization: null, resets_at: null, capacity_usd: null, forecast: null, used_usd: 0 }),
            win({ key: 'weekly', utilization: null, resets_at: null, capacity_usd: null, forecast: null, used_usd: 0 }),
          ],
          history: [],
          limited_min: 0,
        }),
      ],
    });
    expect(html.match(/data-testid="usage-account"/g)).toHaveLength(2);
    expect(html).toContain('Max 20x');
    expect(html).toContain('5 h window: 42% used');
    expect(html).toContain('Weekly window: 93% used');
    expect(html).toContain('holds about');
    expect(html).toContain('At this pace it resets first');
    expect(html).toMatch(/At this pace it runs out/);
    expect(html).toContain('At its limit 15 min in this range');
    expect(html.match(/data-limited=""/g)).toHaveLength(1);
    expect(html).toContain('at its limit');
    // The account without reports.
    expect(html).toContain('plan unknown');
    expect(html).toContain('5 h window: unknown');
    expect(html).toMatch(/limited until/);
    expect(html).toContain('No history in this range yet');
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('loading and empty states', () => {
    expect(render(undefined)).toContain('Loading…');
    expect(render({ range: '24h', since: iso(NOW), until: iso(NOW), step_s: 900, accounts: [] })).toContain(
      'No accounts yet.',
    );
  });

  it('forecastText, linePaths, minutesLabel', () => {
    expect(forecastText(win({ forecast: null }))).toBeNull();
    expect(forecastText(win({}))).toEqual({ text: 'At this pace it resets first', tone: null });
    expect(forecastText(win({ forecast: { exhaust_at: iso(NOW), resets_first: false } }), NOW)).toEqual({
      text: 'Used up',
      tone: 'red',
    });
    expect(
      forecastText(win({ forecast: { exhaust_at: iso(NOW + 5 * 3_600_000), resets_first: false } }), NOW)!.tone,
    ).toBe('yellow');
    // A gap splits the line.
    expect(linePaths(account({}).history, 'five_hour', 3)).toHaveLength(2);
    expect(linePaths(account({}).history, 'weekly', 3)).toHaveLength(1);
    expect(minutesLabel(45)).toBe('45 min');
    expect(minutesLabel(130)).toBe('2 h 10 min');
    expect(minutesLabel(60 * 72)).toBe('3 days');
  });
});

describe('at-limit bands stay inside the plot (VM-1262)', () => {
  const l = (...m: number[]) => m.map((limited_min) => ({ limited_min }));
  it('clips the first and last slots to half bands', () => {
    // Two slots, the last limited: it covers the right half only, not W/2…1.5W.
    expect(limitBands(l(0, 25), 600)).toEqual([[300, 600]]);
    expect(limitBands(l(10, 0), 600)).toEqual([[0, 300]]);
    expect(limitBands(l(0, 5, 0, 0, 5), 600)).toEqual([
      [75, 225],
      [525, 600],
    ]);
  });
  it('merges contiguous limited slots into one band (no darker overlap) and fills the plot when all are limited', () => {
    expect(limitBands(l(5, 5), 600)).toEqual([[0, 600]]);
    expect(limitBands(l(5, 5, 0, 5, 5, 5), 600)).toEqual([
      [0, 180],
      [300, 600],
    ]);
    expect(limitBands(l(7), 600)).toEqual([[0, 600]]);
    expect(limitBands([], 600)).toEqual([]);
  });
  it('every band is inside [0, W] for any history', () => {
    for (let n = 1; n < 30; n++) {
      const h = l(...Array.from({ length: n }, (_, i) => (i * 7) % 3));
      for (const [a, b] of limitBands(h, 600)) {
        expect(a).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(600);
        expect(b).toBeGreaterThan(a);
      }
    }
  });
});
