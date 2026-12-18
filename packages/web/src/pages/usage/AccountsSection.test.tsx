// Usage page account section (task VM-1008): windows with use, resets, capacity and forecast, plan and limit state,
// and the history chart with the limited periods — rendered from a fixture report.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AccountUsage, AccountUsageReport, AccountUsageWindow } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  accountUsageKey,
  AccountsSection,
  axisX,
  chartAxis,
  forecastText,
  latestPoint,
  limitBands,
  linePaths,
  minutesLabel,
  nearestSample,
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
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <AccountsSection query={{ range: '24h' }} />
      </QueryClientProvider>
    </MemoryRouter>,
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

  it("the chart's label says 'unknown' without a % for an account without window data (VM-2059)", () => {
    const html = render({
      range: '24h',
      since: iso(NOW - 86_400_000),
      until: iso(NOW),
      step_s: 900,
      accounts: [
        account({
          name: 'codex-pi',
          history: [{ at: iso(NOW), five_hour: null, weekly: null, limited_min: 20 }],
          limited_min: 20,
        }),
      ],
    });
    expect(html).toContain('latest 5 h unknown, weekly unknown;');
    expect(html).not.toContain('unknown%');
    expect(
      render({ range: '24h', since: iso(NOW - 86_400_000), until: iso(NOW), step_s: 900, accounts: [account({})] }),
    ).toContain('latest 5 h 42%, weekly 93%;');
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
    const axis = { from: NOW - 2 * 3_600_000, to: NOW, step: 3_600_000 };
    expect(linePaths(account({}).history, 'five_hour', axis)).toHaveLength(2);
    expect(linePaths(account({}).history, 'weekly', axis)).toHaveLength(1);
    expect(minutesLabel(45)).toBe('45 min');
    expect(minutesLabel(130)).toBe('2 h 10 min');
    expect(minutesLabel(60 * 72)).toBe('3 days');
  });
});

describe('the chart spans the selected range (VM-1821)', () => {
  const H0 = Date.parse('2026-12-13T00:00:00Z');
  const HOUR = 3_600_000;
  // Today so far: 00:00 … 16:00, 15-minute buckets.
  const axis = chartAxis({ since: iso(H0), until: iso(H0 + 16 * HOUR), step_s: 900 });
  const at = (h: number) => iso(H0 + h * HOUR);

  it('the axis is the range, not the samples; labels differ with one sample', () => {
    expect(axis).toEqual({ from: H0, to: H0 + 16 * HOUR, step: 900_000 });
    expect(axisX(axis, H0)).toBe(0);
    expect(axisX(axis, H0 + 8 * HOUR)).toBe(300);
    expect(axisX(axis, H0 + 20 * HOUR)).toBe(600);
    expect(axisX(axis, H0 - HOUR)).toBe(0);
    const html = renderToString(
      <MemoryRouter>
        <QueryClientProvider
          client={(() => {
            const qc = new QueryClient();
            qc.setQueryData(accountUsageKey({ range: '24h' }), {
              range: 'custom',
              since: iso(H0),
              until: iso(H0 + 16 * HOUR),
              step_s: 900,
              accounts: [account({ history: [{ at: at(15.75), five_hour: 0.16, weekly: 0.74, limited_min: 0 }] })],
            } satisfies AccountUsageReport);
            return qc;
          })()}
        >
          <AccountsSection query={{ range: '24h' }} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const labels = [...html.matchAll(/<span>([^<]*\d\d:\d\d)<\/span>/g)].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    expect(labels[0]).not.toBe(labels[1]);
  });

  it('one sample draws a step from its time to now, not an invisible point', () => {
    const one = [{ at: at(15.75), five_hour: 0.16, weekly: 0.74, limited_min: 0 }];
    expect(linePaths(one, 'five_hour', axis)).toEqual(['M590.6,100.8 L600.0,100.8']);
    expect(linePaths(one, 'weekly', axis)).toEqual(['M590.6,31.2 L600.0,31.2']);
    expect(latestPoint(one, 'weekly', axis)).toEqual({ x: 590.625, y: expect.closeTo(31.2, 5) });
    expect(latestPoint([{ ...one[0]!, weekly: null }], 'weekly', axis)).toBeNull();
  });

  it('a limited sample covers its bucket, not the whole plot', () => {
    expect(limitBands([{ at: at(15.75), limited_min: 15 }], 600, axis)).toEqual([[590.625, 600]]);
    expect(
      limitBands(
        [
          { at: at(4), limited_min: 15 },
          { at: at(4.25), limited_min: 5 },
          { at: at(8), limited_min: 15 },
        ],
        600,
        axis,
      ),
    ).toEqual([
      [150, 168.75],
      [300, 309.375],
    ]);
  });

  it('hover picks the sample nearest in time', () => {
    const h = [{ at: at(1) }, { at: at(2) }, { at: at(10) }];
    expect(nearestSample(h, H0)).toBe(0);
    expect(nearestSample(h, H0 + 5 * HOUR)).toBe(1);
    expect(nearestSample(h, H0 + 7 * HOUR)).toBe(2);
  });
});

describe('at-limit bands stay inside the plot (VM-1262)', () => {
  // Slots one step apart filling the axis: slot i covers [i, i + 1] steps.
  const l = (...m: number[]) => m.map((limited_min, i) => ({ at: iso(i * 1000), limited_min }));
  const ax = (n: number) => ({ from: 0, to: n * 1000, step: 1000 });
  it('the last slot ends at the plot edge', () => {
    expect(limitBands(l(0, 25), 600, ax(2))).toEqual([[300, 600]]);
    expect(limitBands(l(10, 0), 600, ax(2))).toEqual([[0, 300]]);
    expect(limitBands(l(0, 5, 0, 0, 5), 600, ax(5))).toEqual([
      [120, 240],
      [480, 600],
    ]);
  });
  it('merges contiguous limited slots into one band (no darker overlap) and fills the plot when all are limited', () => {
    expect(limitBands(l(5, 5), 600, ax(2))).toEqual([[0, 600]]);
    expect(limitBands(l(5, 5, 0, 5, 5, 5), 600, ax(6))).toEqual([
      [0, 200],
      [300, 600],
    ]);
    expect(limitBands(l(7), 600, ax(1))).toEqual([[0, 600]]);
    expect(limitBands([], 600, ax(1))).toEqual([]);
  });
  it('every band is inside [0, W] for any history, also past the axis', () => {
    for (let n = 1; n < 30; n++) {
      const h = l(...Array.from({ length: n }, (_, i) => (i * 7) % 3));
      for (const [a, b] of limitBands(h, 600, ax(Math.max(1, n - 2)))) {
        expect(a).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(600);
        expect(b).toBeGreaterThan(a);
      }
    }
  });
});
