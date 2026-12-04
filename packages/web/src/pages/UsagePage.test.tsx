// Usage page (task VM-309 of VM-8): helpers (buckets, durations, success, sums) and the rendered page with data.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunGroup, RunStats, UsageReport } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  shortDuration,
  rangeStart,
  sinceFor,
  successRate,
  runsSub,
  sumGroups,
  testTasksSub,
  tokenParts,
  totalTokens,
  UsagePage,
  usageBuckets,
} from './UsagePage.js';

const group = (over: Partial<RunGroup>): RunGroup => ({
  key: {},
  runs: 1,
  succeeded: 1,
  failed: 0,
  other: 0,
  active: 0,
  sessions: 0,
  input: 100,
  output: 50,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.5,
  duration_ms: 60_000,
  timed: 1,
  ...over,
});

const usagePoint = (bucket: string, cost: number, input: number) => ({
  bucket,
  provider: 'claude' as const,
  model: 'opus',
  input,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  requests: 1,
  cost_usd: cost,
  unpriced: 0,
});

describe('usage helpers', () => {
  it('sums tasks per test run over the groups (task VM-511)', () => {
    const sum = sumGroups([
      group({ test_tasks: { runs: 3, tasks: 4 } }),
      group({}),
      group({ test_tasks: { runs: 2, tasks: 13 } }),
    ]);
    expect(sum.test_tasks).toEqual({ runs: 5, tasks: 17 });
    expect(testTasksSub(sum)).toBe('3.4 tasks per test run');
    expect(testTasksSub({ test_tasks: { runs: 2, tasks: 2 } })).toBe('1 task per test run');
    expect(testTasksSub(sumGroups([group({})]))).toBeNull();
  });

  it('fills empty buckets and sums the models of one bucket', () => {
    const b = usageBuckets({
      since: '2026-12-01T10:20:00.000Z',
      until: '2026-12-01T13:05:00.000Z',
      by: 'hour',
      series: [
        usagePoint('2026-12-01T11:00:00.000Z', 1, 10),
        { ...usagePoint('2026-12-01T11:00:00.000Z', 0.5, 5), model: 'sonnet' },
        usagePoint('2026-12-01T13:00:00.000Z', 2, 20),
      ],
    });
    expect(b.map((x) => [new Date(x.at).toISOString().slice(11, 16), x.cost, x.tokens])).toEqual([
      ['10:00', 0, 0],
      ['11:00', 1.5, 15],
      ['12:00', 0, 0],
      ['13:00', 2, 20],
    ]);
  });

  it('sums each bucket per account for the by-account split (VM-740)', () => {
    const b = usageBuckets({
      since: '2026-12-01T11:00:00.000Z',
      until: '2026-12-01T11:30:00.000Z',
      by: 'hour',
      series: [
        { ...usagePoint('2026-12-01T11:00:00.000Z', 1, 10), account_id: 'A' },
        { ...usagePoint('2026-12-01T11:00:00.000Z', 0.5, 5), account_id: 'A', model: 'sonnet' },
        { ...usagePoint('2026-12-01T11:00:00.000Z', 0.25, 3), account_id: null },
      ],
    });
    expect(b).toHaveLength(1);
    expect(b[0]!.byAccount).toEqual({ A: { cost: 1.5, tokens: 15 }, '': { cost: 0.25, tokens: 3 } });
    expect(b[0]!.cost).toBe(1.75);
  });

  it('formats durations and success, sums groups and tokens', () => {
    expect(shortDuration(null)).toBe('—');
    expect(shortDuration(42_000)).toBe('42s');
    expect(shortDuration(14 * 60_000)).toBe('14m');
    expect(shortDuration(125 * 60_000)).toBe('2h 5m');
    expect(successRate({ succeeded: 0, failed: 0, other: 0 })).toBe('—');
    expect(successRate({ succeeded: 3, failed: 1, other: 0 })).toBe('75%');
    const s = sumGroups([group({}), group({ succeeded: 0, failed: 1, cost_usd: 0.25, cache_read: 1000 })]);
    expect(s).toMatchObject({ runs: 2, succeeded: 1, failed: 1, cost_usd: 0.75, duration_ms: 120_000, timed: 2 });
    expect(totalTokens(s)).toBe(1300);
    // Sessions are summed but never part of the success rate (VM-410).
    const withSessions = sumGroups([
      group({ succeeded: 4, failed: 1, other: 1 }),
      group({ succeeded: 0, sessions: 3 }),
    ]);
    expect(withSessions).toMatchObject({ succeeded: 4, failed: 1, other: 1, sessions: 3 });
    expect(runsSub(withSessions)).toBe('67% of 6 succeeded');
    expect(runsSub(group({ succeeded: 0, sessions: 2 }))).toBe('none ended');
    expect(successRate(group({ succeeded: 0, sessions: 2 }))).toBe('—');
    // The Tokens tile's sub line accounts for the whole total, cache included (VM-366).
    expect(tokenParts(s)).toEqual(['200 in', '100 out', '1.0k cache']);
    expect(tokenParts({ input: 388_000, output: 78_000, cache_read: 900_000, cache_write: 234_000 }).join(' · ')).toBe(
      '388k in · 78k out · 1.1M cache',
    );
    expect(tokenParts(group({}))).toEqual(['100 in', '50 out']);
    expect(sinceFor('24h', Date.parse('2026-12-01T10:20:30Z'))).toBe('2026-11-30T10:20:00.000Z');
  });

  it('the chart window has N buckets for an N-day range and 24 for 24 hours (VM-433)', () => {
    const now = Date.parse('2026-12-03T12:33:00Z');
    const count = (range: '24h' | '7d' | '30d', by: 'hour' | 'day') =>
      usageBuckets({ since: rangeStart(range, now), until: new Date(now).toISOString(), by, series: [] }).length;
    expect(rangeStart('7d', now)).toBe('2026-11-27T00:00:00.000Z');
    expect(rangeStart('24h', now)).toBe('2026-12-02T13:00:00.000Z');
    expect(count('7d', 'day')).toBe(7);
    expect(count('30d', 'day')).toBe(30);
    expect(count('24h', 'hour')).toBe(24);
  });
});

describe('UsagePage', () => {
  const project = { id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop', internal: false } as Project;
  function render(path: string) {
    const c = new QueryClient();
    c.setQueryData(PROJECTS_KEY, [project]);
    const now = Date.now();
    const since = sinceFor('7d', now);
    const stats = (groups: RunGroup[]): RunStats => ({ group_by: [], groups, total: groups.length });
    c.setQueryData(
      ['runs', 'stats', 'usage-page', 'project', since, null],
      stats([
        group({
          key: { project_id: project.id },
          runs: 4,
          succeeded: 3,
          failed: 1,
          cost_usd: 12.5,
          timed: 4,
          duration_ms: 4 * 600_000,
        }),
      ]),
    );
    const report: UsageReport = {
      since: new Date(now - 3 * 86_400_000).toISOString(),
      until: new Date(now).toISOString(),
      by: 'day',
      series: [usagePoint(new Date(now - 86_400_000).toISOString(), 12.5, 2_000_000)],
      totals: { ...usagePoint('', 12.5, 2_000_000), unpriced: 2 } as never,
    };
    c.setQueryData(['usage', 'page', '7d', null, false], report);
    c.setQueryData(
      ['runs', 'usage-page', since, null],
      [
        {
          id: '01RUN000000000000000000001',
          project_id: project.id,
          mode: 'dev',
          model: 'opus',
          status: 'succeeded',
          started_at: new Date(now - 700_000).toISOString(),
          ended_at: new Date(now - 100_000).toISOString(),
          usage: { input: 1000, output: 200, cache_read: 0, cache_write: 0, cost_usd: 3.21 },
        } as unknown as Run,
      ],
    );
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={path}>
          <UsagePage />
        </StaticRouter>
      </QueryClientProvider>,
    );
  }

  it('shows KPIs, the chart, the project breakdown and the most expensive runs', () => {
    const html = render('/usage');
    expect(html).toContain('$12.50');
    expect(html).toContain('title="100 in · 50 out"');
    expect(html).toContain('excl. 2 unpriced');
    expect(html).toContain('75% of 4 succeeded');
    expect(html).toContain('4 timed runs');
    expect(html).toContain('10m'); // average run
    expect(html).toContain('Cost per day · 7 days');
    expect(html).toContain('href="/projects/shop"');
    expect(html).toContain('$3.21');
    expect(html).toContain('href="/projects/shop/runs/01RUN000000000000000000001"');
    expect(html).not.toContain('undefined');
  });
});
