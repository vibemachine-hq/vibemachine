// Usage page › efficiency (task VM-1010): cache share and savings, wasted spend by reason with linked runs, cost per
// finished task (median, mean, by type, per day) and tasks done per day.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, UsageEfficiency } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import {
  costPerDone,
  dayLabel,
  EfficiencySection,
  efficiencyKey,
  HoverLine,
  trendSegments,
} from './EfficiencySection.js';

const SINCE = '2026-11-24T00:00:00.000Z';
const PREV = { since: '2026-11-01T00:00:00.000Z', until: SINCE };
const P = { id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop', internal: false } as Project;
const day = (d: string, over: Partial<UsageEfficiency['throughput'][number]> = {}) => ({
  day: d,
  done: 0,
  verified: 0,
  merged: 0,
  work_usd: 0,
  done_median_usd: 0,
  done_mean_usd: 0,
  ...over,
});
const E: UsageEfficiency = {
  since: SINCE,
  until: '2026-11-26T12:00:00.000Z',
  cost: { work_usd: 6.5, sessions_usd: 4.25 },
  wasted: {
    cost_usd: 3,
    share: 0.4615,
    failed: { runs: 1, cost_usd: 1 },
    returned: { runs: 1, cost_usd: 2 },
    reasons: [
      { reason: 'failed', runs: 1, cost_usd: 1 },
      { reason: 'stopped', runs: 0, cost_usd: 0 },
      { reason: 'lost', runs: 0, cost_usd: 0 },
      { reason: 'returned', runs: 1, cost_usd: 2 },
    ],
    runs: [
      {
        run_id: '01RUN0000000000000000RETURN',
        project_id: P.id,
        mode: 'dev',
        status: 'succeeded',
        reason: 'returned',
        cost_usd: 2,
        task: { id: '01T3', key: 'SH-3' },
      },
      {
        run_id: '01RUN0000000000000000FAILED',
        project_id: P.id,
        mode: 'dev',
        status: 'failed',
        reason: 'failed',
        cost_usd: 1,
        task: null,
      },
    ],
  },
  ends: [
    { status: 'succeeded', reason: 'other', runs: 3, cost_usd: 4.5 },
    { status: 'succeeded', reason: 'context limit', runs: 1, cost_usd: 1 },
    { status: 'failed', reason: 'other', runs: 1, cost_usd: 1 },
  ],
  finished_tasks: {
    count: 2,
    total_usd: 8.5,
    mean_usd: 4.25,
    median_usd: 4.25,
    by_type: [{ type: 'feature', count: 2, total_usd: 8.5, mean_usd: 4.25, median_usd: 4.25 }],
  },
  cache: {
    cache_read: 1_000_010,
    input: 600,
    cache_write: 0,
    share: 0.9994,
    savings_usd: 1.9,
    by_model: [{ model: 'sonnet', cache_read: 1_000_000, savings_usd: 1.9 }],
    unpriced_models: ['mystery'],
  },
  throughput: [
    day('2026-11-24', { work_usd: 1 }),
    day('2026-11-25', { done: 2, verified: 1, merged: 1, work_usd: 6.5, done_median_usd: 4.25, done_mean_usd: 4.25 }),
    day('2026-11-26', { done: 1, work_usd: 2, done_median_usd: 3, done_mean_usd: 3 }),
  ],
};

function render(e: UsageEfficiency | undefined) {
  const c = new QueryClient();
  c.setQueryData(PROJECTS_KEY, [P]);
  if (e) c.setQueryData(efficiencyKey({ since: SINCE, until: null }, null), e);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/usage">
        <EfficiencySection
          win={{ since: SINCE, until: null }}
          prev={PREV}
          vs="the previous 7 days"
          slug=""
          project={null}
        />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('EfficiencySection (VM-1010)', () => {
  it('shows cache, wasted spend with its runs, cost per finished task and the per-day trend', () => {
    const html = render(E);
    // Tiles.
    expect(html).toContain('Cache reads');
    expect(html).toContain('$1.90 saved');
    expect(html).toContain('1 unpriced');
    expect(html).toContain('Wasted spend');
    expect(html).toMatch(/46% of work · 2 runs/);
    expect(html).toMatch(/median · mean \$4\.25 · 2 tasks/);
    expect(html).toMatch(/Tasks done/);
    expect(html).toContain('1 verified · 1 merged');
    // Wasted: reasons with runs, zero reasons left out; runs linked with their task.
    expect(html).toContain('Returned from review');
    expect(html).toContain('Failed runs');
    expect(html).not.toContain('Stopped runs');
    expect(html).toContain('href="/projects/shop/runs/01RUN0000000000000000RETURN"');
    expect(html).toContain('href="/projects/shop/board?task=SH-3"');
    // Trend: done bars, cost lines, by type.
    expect(html).toContain('data-testid="usage-done-chart"');
    expect(html).toContain('Tasks done per day: 3 in total, at most 2 a day');
    expect(html).toContain('data-testid="usage-cost-trend"');
    expect(html).toContain('data-testid="usage-finished-by-type"');
    // Run ends (VM-1681): "context limit" its own row.
    expect(html).toContain('data-testid="usage-run-ends"');
    expect(html).toMatch(/>succeeded<\/td><td[^>]*>context limit<\/td><td[^>]*>1<\/td>/);
    expect(html).toMatch(/>succeeded<\/td><td[^>]*>—<\/td><td[^>]*>3<\/td>/);
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('a day whose value stands alone draws a dot, not an empty box (VM-1241)', () => {
    const lone: UsageEfficiency = {
      ...E,
      throughput: [
        day('2026-11-24', { work_usd: 1 }),
        day('2026-11-25', { done: 1, work_usd: 0.6, done_median_usd: 0.6, done_mean_usd: 0.6 }),
        day('2026-11-26', { work_usd: 2 }),
      ],
    };
    const html = render(lone);
    const svg = html.slice(html.indexOf('data-testid="usage-cost-trend"'));
    // Median and per-done-task: one dot each (a zero-length round-capped segment), no bare 'M x,y' path.
    expect(svg.match(/data-testid="trend-dot"/g)?.length).toBe(2);
    expect(svg).toMatch(/d="M\d+\.\d,\d+\.\d l0,0"[^>]*stroke-linecap="round"/);
    expect(svg).not.toMatch(/d="M[\d.]+,[\d.]+"/);
    // Two days in a row are a line, no dots.
    expect(render(E)).not.toContain('data-testid="trend-dot"');
  });

  it('empty range and loading', () => {
    const empty: UsageEfficiency = {
      ...E,
      wasted: {
        ...E.wasted,
        cost_usd: 0,
        share: 0,
        reasons: E.wasted.reasons.map((r) => ({ ...r, runs: 0, cost_usd: 0 })),
        runs: [],
      },
      ends: [],
      finished_tasks: { count: 0, total_usd: 0, mean_usd: 0, median_usd: 0, by_type: [] },
      throughput: [day('2026-11-24')],
    };
    const html = render(empty);
    expect(html).toContain('No wasted spend in this range.');
    expect(html).toContain('No work run ended in this range.');
    expect(html).toContain('No task finished in this range.');
    expect(html).toContain('no task finished');
    expect(render(undefined)).toContain('…');
  });

  it('helpers', () => {
    expect(costPerDone({ work_usd: 6, done: 3 })).toBe(2);
    expect(costPerDone({ work_usd: 6, done: 0 })).toBeNull();
    expect(dayLabel('2026-11-25')).toBe('Nov 25');
    expect(trendSegments([1, null, 2, 2], 2, 400, 100)).toEqual(['M50.0,50.0', 'M250.0,0.0 L350.0,0.0']);
  });

  // VM-1741: the hovered day's line took room and wrapped, so the card grew and every card below jumped on hover.
  it("the hovered day's line overlays the charts; the range keeps the line's height", () => {
    const rest = renderToString(<HoverLine rest="Nov 24 – Nov 25" hover={null} />);
    expect(rest).toContain('Nov 24 – Nov 25');
    expect(rest).not.toContain('usage-day-readout');
    const hovered = renderToString(<HoverLine rest="Nov 24 – Nov 25" hover="Nov 25: 3 done · 2 verified" />);
    expect(hovered).toMatch(/<span class="invisible">Nov 24 – Nov 25<\/span>/);
    expect(hovered).toMatch(/class="[^"]*\babsolute\b[^"]*" data-testid="usage-day-readout">Nov 25: 3 done/);
  });
});
