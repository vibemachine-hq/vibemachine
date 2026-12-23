// Usage page (task VM-309 of VM-8): helpers (buckets, durations, success, sums) and the rendered page with data.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunGroup, RunStats, UsageEfficiency, UsageReport } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { renderBothModes } from '../ui/renderModes.js';
import { efficiencyKey } from './usage/EfficiencySection.js';
import { periodOf, previousOf } from './usage/period.js';
import {
  chartCsv,
  axisBuckets,
  bucketLabel,
  chartStart,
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
  ProjectScope,
  ProjectScopeNote,
  projectScope,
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

describe('chart labels in other time zones (VM-2540)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['UTC', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'])('%s: the last bar is today', (tz) => {
    vi.stubEnv('TZ', tz);
    const now = Date.parse('2026-12-22T18:22:00Z');
    expect(new Date(now).getHours()).toBe({ UTC: 18, 'America/New_York': 13, 'America/Los_Angeles': 10 }[tz] ?? 3);
    const since = rangeStart('7d', now);
    const buckets = usageBuckets({ since, until: new Date(now).toISOString(), by: 'day', series: [] });
    expect(axisBuckets(buckets).map((b) => bucketLabel(b.at, 'day'))).toEqual(['16 Dec', '19 Dec', '22 Dec']);
  });

  it('hours stay in the local time zone', () => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(bucketLabel(Date.parse('2026-12-22T18:00:00Z'), 'hour')).toBe('13:00');
  });
});

describe('usage CSV and chart windows (VM-1012)', () => {
  it('the chart as CSV, split per account', () => {
    const rows = chartCsv(
      [
        {
          at: Date.parse('2026-12-01T00:00:00Z'),
          cost: 0.1 + 0.2,
          tokens: 30,
          unpriced: 0,
          byAccount: { A: { cost: 0.3, tokens: 30 } },
        },
      ],
      [{ key: 'A', label: 'cl-a' }],
    );
    expect(rows).toEqual([
      ['bucket_start', 'cost_usd', 'tokens', 'unpriced', 'cl-a cost_usd', 'cl-a tokens'],
      ['2026-12-01T00:00:00.000Z', 0.3, 30, 0, 0.3, 30],
    ]);
  });

  it('the axis labels start, middle and end once each: no repeat with one or two buckets (VM-1242)', () => {
    expect(axisBuckets(['00:00'])).toEqual(['00:00']);
    expect(axisBuckets(['00:00', '01:00'])).toEqual(['00:00', '01:00']);
    expect(axisBuckets(['00:00', '01:00', '02:00'])).toEqual(['00:00', '01:00', '02:00']);
    expect(axisBuckets(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toEqual(['a', 'd', 'g']);
  });

  it('presets keep whole buckets; today and custom start at their first day', () => {
    const now = Date.parse('2026-12-03T12:33:00Z');
    expect(chartStart({ key: '7d', since: 'x' }, now)).toBe('2026-11-27T00:00:00.000Z');
    expect(chartStart({ key: 'custom', since: '2026-11-01T00:00:00.000Z' }, now)).toBe('2026-11-01T00:00:00.000Z');
  });
});

describe('UsagePage', () => {
  const project = { id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop', internal: false } as Project;
  function render(path: string, { withReport = true, listed = true } = {}) {
    const c = new QueryClient();
    if (listed) c.setQueryData(PROJECTS_KEY, [project]);
    const now = Date.now();
    const period = periodOf(new URLSearchParams(path.split('?')[1] ?? ''), now);
    const since = period.since;
    const prev = previousOf(period);
    const stats = (groups: RunGroup[]): RunStats => ({ group_by: [], groups, total: groups.length });
    // The previous period cost $10 (VM-1012): the Cost tile shows +25 %.
    c.setQueryData(
      ['runs', 'stats', 'usage-page', 'project', prev.since, prev.until, null],
      stats([group({ key: { project_id: project.id }, cost_usd: 10 })]),
    );
    c.setQueryData(
      ['runs', 'stats', 'usage-page', 'project', since, null, null],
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
    if (withReport) c.setQueryData(['usage', 'page', chartStart(period, now), null, 'day', null, false], report);
    c.setQueryData(
      ['runs', 'usage-page', since, null, null],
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
    // One period line, deltas vs the previous period and a CSV button per section (VM-1012).
    expect(html).toContain('Last 7 days · changes compared with the previous 7 days');
    expect(html).toContain('▲ 25%');
    expect(html).toContain('title="$10.00 in the previous 7 days"');
    expect(html).toContain('data-csv="cost per day"');
    expect(html).toContain('data-csv="the breakdown by project"');
    expect(html).toContain('href="/projects/shop"');
    expect(html).toContain('$3.21');
    // The older list says how it differs from Where the money goes › Top runs by cost in the range (VM-1242).
    expect(html).toContain('Runs of the range by their whole cost, also what they spent outside it.');
    expect(html).toContain('href="/projects/shop/runs/01RUN000000000000000000001"');
    expect(html).not.toContain('undefined');
  });

  it('a slug that is no project: one note, no tiles, chart or sections; the list loading: one line (VM-2085)', () => {
    const gone = render('/usage?project=gone');
    expect(gone).toContain('No project “gone”: nothing matches this filter.');
    expect(gone).not.toContain('data-testid="usage-kpis"');
    expect(gone).not.toContain('Cost per');
    expect(gone).not.toContain('Project not found');
    const loading = render('/usage?project=shop', { listed: false });
    expect(loading).toContain('Loading…');
    expect(loading).not.toContain('data-testid="usage-kpis"');
    expect(render('/usage?project=shop')).toContain('data-testid="usage-kpis"');
  });

  it("the chart names the period's bucket before its report is there (VM-2085)", () => {
    expect(render('/usage', { withReport: false })).toContain('Cost per day · 7 days');
    expect(render('/usage?range=24h', { withReport: false })).toContain('Cost per hour');
  });
});

describe('project scope (VM-1989)', () => {
  const projects = [{ id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop' }];
  const noop = () => {};
  const scope = (project: string | null, list: typeof projects | undefined, error: unknown = null) =>
    renderToString(
      <>
        <ProjectScope project={project} projects={list} error={error} onChange={noop} />
        <ProjectScopeNote project={project} projects={list} error={error} onClear={noop} />
      </>,
    );

  it('tells all, listed, loading, unlisted and unknown apart', () => {
    expect(projectScope(null, undefined, new Error('x'))).toBe('all');
    expect(projectScope('shop', projects, null)).toBe('listed');
    expect(projectScope('shop', undefined, null)).toBe('loading');
    expect(projectScope('shop', undefined, new Error('Forbidden'))).toBe('unlisted');
    expect(projectScope('gone', projects, null)).toBe('unknown');
  });

  it('a listed project is selected by name, with no note', () => {
    const html = scope('shop', projects);
    expect(html).toMatch(/<option value="shop" selected="">Shop<\/option>/);
    expect(html).not.toContain('usage-project-note');
  });

  it('a failed list keeps the filtered slug selected, says so and offers all projects', () => {
    const html = scope('shop', undefined, new Error('Forbidden.'));
    expect(html).toMatch(/<option value="shop" selected="">shop<\/option>/);
    expect(html).not.toMatch(/<option value="" selected="">/);
    expect(html).toContain('Could not load the project list: Forbidden. Showing usage of “shop” only.');
    expect(html).toContain('Show all projects');
  });

  it('a failed list without a filter only says the list failed', () => {
    const html = scope(null, undefined, new Error('Forbidden'));
    expect(html).toMatch(/<option value="" selected="">All projects<\/option>/);
    expect(html).toContain('Could not load the project list: Forbidden.');
    expect(html).not.toContain('Show all projects');
  });

  it('a stale slug is selected as not found, with a way back to all projects', () => {
    const html = scope('no-such-project', projects);
    expect(html).toMatch(/<option value="no-such-project" selected="">no-such-project \(not found\)<\/option>/);
    expect(html).toContain('No project “no-such-project”: nothing matches this filter.');
    expect(html).toContain('Show all projects');
  });
});

describe('UsagePage in simple mode (VM-2205)', () => {
  const project = { id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop', internal: false } as Project;
  const both = (path = '/usage') => {
    const now = Date.now();
    const period = periodOf(new URLSearchParams(path.split('?')[1] ?? ''), now);
    const stats = (groups: RunGroup[]): RunStats => ({ group_by: [], groups, total: groups.length });
    const efficiency: UsageEfficiency = {
      since: period.since,
      until: new Date(now).toISOString(),
      cost: { work_usd: 6.5, sessions_usd: 1 },
      wasted: {
        cost_usd: 1,
        share: 0.15,
        failed: { runs: 1, cost_usd: 1 },
        returned: { runs: 0, cost_usd: 0 },
        reasons: [{ reason: 'failed', runs: 1, cost_usd: 1 }],
        runs: [],
      },
      ends: [{ status: 'failed', reason: 'other', runs: 1, cost_usd: 1 }],
      finished_tasks: { count: 1, total_usd: 4, mean_usd: 4, median_usd: 4, by_type: [] },
      cache: {
        cache_read: 10,
        input: 10,
        cache_write: 0,
        share: 0.5,
        savings_usd: 1,
        by_model: [],
        unpriced_models: [],
      },
      throughput: [
        {
          day: period.since.slice(0, 10),
          done: 2,
          verified: 1,
          merged: 1,
          work_usd: 6.5,
          done_median_usd: 4,
          done_mean_usd: 4,
        },
      ],
    };
    return renderBothModes(<UsagePage />, {
      location: path,
      seed: (c) => {
        c.setQueryData(PROJECTS_KEY, [project]);
        c.setQueryData(
          ['runs', 'stats', 'usage-page', 'project', period.since, null, null],
          stats([
            group({ key: { project_id: project.id }, runs: 4, cost_usd: 12.5, timed: 4, duration_ms: 2_400_000 }),
          ]),
        );
        c.setQueryData(efficiencyKey({ since: period.since, until: null }, null), efficiency);
      },
    });
  };
  const titles = (html: string) => [...html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]);

  it('cost, runs and tasks done; limits, the project breakdown and top tasks; the rest in one Details fold', () => {
    const { simple } = both();
    const kpis = simple.slice(simple.indexOf('data-testid="usage-kpis"'), simple.indexOf('Cost per day'));
    for (const t of ['>Cost<', '>Runs<', '>Tasks done<', '1 checked · 1 added to the code', '100% of 1 succeeded'])
      expect(kpis, t).toContain(t);
    for (const t of ['>Tokens<', 'Average run', 'priced usage', 'tasks per test run']) expect(kpis, t).not.toContain(t);
    expect(simple).toContain('Cost per day · 7 days');
    expect(simple).not.toContain('By account');
    expect(simple).toContain('>Accounts<');
    expect(simple).not.toContain('limit windows as the provider reports them');
    expect(simple).toContain('>Breakdown<');
    expect(simple).toContain('>Most expensive tasks<');
    expect(simple).toContain('href="/projects/shop"');
    // Projects only, with runs and cost: no tabs, count, slug or analytics columns.
    for (const t of ['>Models<', '>Tasks<', '1 group', '>Succeeded<', '>Change<', '>Avg time<', '>shop<'])
      expect(simple, t).not.toContain(t);
    // Expert only.
    for (const t of [
      '>Nodes<',
      '>Cache reads<',
      '>Most expensive runs<',
      '>Where the money goes<',
      '>Top runs by cost in the range<',
      '>Run ends<',
      'data-csv=',
    ])
      expect(simple, t).not.toContain(t);
    // One closed Details fold with Tokens, the spend on failed work, the cost per finished task and Per day.
    expect(simple.match(/<details data-on-demand="true"/g)?.length).toBeGreaterThanOrEqual(1);
    const fold = simple.slice(simple.indexOf('Details</summary>'));
    expect(simple).toMatch(/<details data-on-demand="true" class="[^"]*"><summary[^>]*><span[^>]*>›<\/span>Details/);
    for (const t of ['>Tokens<', '>Spent on failed work<', '>Average cost of a finished task<', '>Per day<'])
      expect(fold, t).toContain(t);
    expect(titles(simple)).not.toContain('Wasted spend');
  });

  it('expert mode keeps every section, tab and CSV button', () => {
    const { expert } = both();
    for (const t of [
      '>Tokens<',
      'Average run',
      'By account',
      '>Nodes<',
      '>Models<',
      '>Succeeded<',
      '>Most expensive runs<',
      '>Where the money goes<',
      '>Top runs by cost in the range<',
      '>Cache reads<',
      '>Wasted spend<',
      '>Run ends<',
      'data-csv="cost per day"',
      'limit windows as the provider reports them',
    ])
      expect(expert, t).toContain(t);
    expect(expert).not.toContain('data-on-demand');
    expect(expert).not.toContain('Spent on failed work');
  });

  it('a by-account split or another breakdown in the URL falls back to the plain chart and projects', () => {
    const { simple } = both('/usage?split=account&by=model');
    expect(simple).not.toContain('By account');
    expect(simple).toContain('>Project<');
    expect(simple).not.toContain('>Model<');
  });
});
