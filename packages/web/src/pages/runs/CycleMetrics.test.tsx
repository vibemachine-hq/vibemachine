// Work cycle metrics card (VM-1649): the summary line and the measure rows, also with nothing recorded yet.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CycleStats } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CycleMetricsCard, cycleRows, cycleStatsKey, cycleSummary } from './CycleMetrics.js';

const none = { median: null, p75: null, p90: null, max: null };
const empty: CycleStats = {
  window: { since: '2026-12-05T00:00:00.000Z', until: '2026-12-12T00:00:00.000Z', days: 7 },
  runs: { dev: 0, dev_lane: 0, test: 0, merge: 0 },
  merge_runs: { count: 0, per_week: 0, minutes: none, tasks_per_run: null },
  run_merges: { merges: 0, conflicts: 0, rate: null, by_group: [], by_dev_length: [] },
  review: { verified: 0, rejected: 0, rejection_rate: null, hours_to_verified: none },
  dev_runs: {
    runs: 0,
    minutes: none,
    tasks_per_run: { mean: null, median: null, max: null },
    context_share: { runs: 0, ...none, median_8_plus_tasks: null },
  },
  gate_sessions: { sessions: 0, failed: 0, failed_per_week: 0 },
  released_after_failure: { failed_runs: 0, tasks: 0, per_failed_run: null },
  per_task_merges: null,
  fallback_merge_tasks: null,
  cycle_time_hours: null,
  dev_idle_minutes: null,
  owner_checks: { answered: 0, failed: 0, failed_rate: null, by_verified_in: [] },
  pre_merge_gates: {
    gates: 0,
    passed: 0,
    failed: 0,
    overridden: 0,
    pending: 0,
    held_minutes_total: 0,
    held_minutes: none,
  },
  footprints: { hot_files: ['docs/CONFIG.md'], parallel: null },
};

const full: CycleStats = {
  ...empty,
  run_merges: { ...empty.run_merges, merges: 40, conflicts: 2, rate: 0.05 },
  review: {
    verified: 30,
    rejected: 2,
    rejection_rate: 0.063,
    hours_to_verified: { median: 1.2, p75: 2, p90: 2.6, max: 5 },
  },
  dev_runs: {
    ...empty.dev_runs,
    runs: 12,
    minutes: { median: 31, p75: 40, p90: 50, max: 70 },
    tasks_per_run: { mean: 3.5, median: 3, max: 8 },
  },
  gate_sessions: { sessions: 4, failed: 1, failed_per_week: 1 },
  per_task_merges: { merges: 25, conflicts: 3, rate: 0.12, attempts_over_one: 2, latency_minutes: none },
  fallback_merge_tasks: { count: 1, per_week: 1 },
  cycle_time_hours: { median: 3.5, p75: 5, p90: 8, max: 12 },
  owner_checks: {
    answered: 10,
    failed: 1,
    failed_rate: 0.1,
    by_verified_in: [
      { verified_in: 'test_machine', answered: 6, failed: 0 },
      { verified_in: 'unknown', answered: 4, failed: 1 },
    ],
  },
  pre_merge_gates: {
    gates: 3,
    passed: 2,
    failed: 1,
    overridden: 1,
    pending: 1,
    held_minutes_total: 150,
    held_minutes: { median: 40, p75: 50, p90: 60, max: 60 },
  },
  footprints: {
    hot_files: ['docs/CONFIG.md', 'docs/SPEC.md'],
    parallel: {
      tasks: 20,
      sources: { paths: 5, text: 8, learned: 4, none: 3 },
      pairs: 9,
      predicted: 4,
      actual: 3,
      both: 2,
      missed: 1,
      false_alarms: 2,
      without_footprint: 3,
      precision: 0.5,
      recall: 0.667,
    },
  },
};

describe('work cycle metrics (VM-1649)', () => {
  it('summarizes the per-task conflict rate, review → verified and cycle time', () => {
    expect(cycleSummary(full)).toBe('per-task merge conflicts 12 % · review → verified 1.2 h · cycle time 3.5 h');
    expect(cycleSummary(empty)).toBe('run-end merge conflicts —');
  });

  it('lists every measure; nothing recorded reads as such, never null or NaN', () => {
    const text = cycleRows(empty)
      .map((r) => `${r.label}: ${r.value}`)
      .join('\n');
    expect(text).toContain('Per-task merges: not recorded yet');
    expect(text).toContain('Footprint predictions: not recorded yet');
    expect(text).toContain('Hot files: docs/CONFIG.md and lockfiles');
    expect(text).not.toMatch(/null|NaN|undefined/);
    const rows = Object.fromEntries(cycleRows(full).map((r) => [r.label, r.value]));
    expect(rows['Run-end merges']).toBe('5 % conflicts (2 of 40)');
    expect(rows['Per-task merges']).toBe('12 % conflicts (3 of 25)');
    expect(rows['Review → verified']).toBe('median 1.2 h, p90 2.6 h · 30 verified, 2 rejected');
    expect(rows['Dev runs']).toBe('12 · median 31 min · 3.5 tasks each');
    expect(rows['Footprint predictions']).toBe('precision 50 %, recall 67 % over 9 parallel pairs');
    // VM-1662: owner checks answered failed, by where the run checked them first.
    expect(rows['Owner checks failed']).toBe('10 % (1 of 10) · test machine 0/6, unknown 1/4');
    expect(text).toContain('Owner checks failed: none answered');
    // VM-1700: pre-merge gates run, passed, failed and how long they held merges.
    expect(text).toContain('Pre-merge gates: none');
    expect(rows['Pre-merge gates']).toBe(
      '3 run (2 passed, 1 failed) · 1 settled by the owner · held median 40 min, 2.5 h in all · 1 pending',
    );
  });

  it('renders collapsed with the summary from the cached stats', () => {
    const c = new QueryClient();
    c.setQueryData(cycleStatsKey('P'), full);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <CycleMetricsCard projectId="P" />
      </QueryClientProvider>,
    );
    expect(html).toContain('Work cycle · last 7 days');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('per-task merge conflicts 12 %');
  });
});
