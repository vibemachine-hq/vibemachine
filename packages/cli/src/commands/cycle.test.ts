import type { CycleStats, ModelScorecard } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { cycleLines, cycleShowLines, scorecardLines } from './cycle.js';

const none = { median: null, p75: null, p90: null, max: null };
const empty: CycleStats = {
  window: { since: '2026-12-04T16:30:00.000Z', until: '2026-12-11T16:30:00.000Z', days: 7 },
  runs: { dev: 0, dev_lane: 0, test: 0, merge: 0 },
  merge_runs: { count: 0, per_week: 0, minutes: none, tasks_per_run: null },
  run_merges: {
    merges: 0,
    conflicts: 0,
    rate: null,
    by_group: [],
    by_dev_length: [{ bucket: '<20', min_minutes: 0, max_minutes: 20, merges: 0, conflicts: 0, rate: null }],
  },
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

describe('vibem cycle stats (task VM-1600)', () => {
  it('prints dashes for an empty window and names the workflow v2 measures not recorded yet', () => {
    const out = cycleLines(empty).join('\n');
    expect(out).toContain('run-end merges: 0 merges, 0 conflicts (-)');
    expect(out).toContain('review → verified: 0 verified, 0 rejected (-); hours -');
    expect(out).toContain('per-task merges: not recorded yet (workflow v2)');
    expect(out).toContain('dev idle on a full cycle: not recorded yet (workflow v2)');
    expect(out).toContain('owner checks answered failed: none answered');
    const checks = cycleLines({
      ...empty,
      owner_checks: {
        answered: 4,
        failed: 1,
        failed_rate: 0.25,
        by_verified_in: [{ verified_in: 'docker', answered: 4, failed: 1 }],
      },
    }).join('\n');
    expect(checks).toContain('owner checks answered failed: 1 of 4 (25 %); by where the run checked first: docker 1/4');
    expect(out).not.toMatch(/undefined|null|NaN/);
    // VM-1700: the pre-merge gate line.
    expect(out).toContain(
      'pre-merge gates: 0 run (0 passed, 0 failed), 0 settled by the owner, 0 pending; held merges -',
    );
    const gates = cycleLines({
      ...empty,
      pre_merge_gates: {
        gates: 2,
        passed: 1,
        failed: 1,
        overridden: 0,
        pending: 1,
        held_minutes_total: 70,
        held_minutes: { median: 30, p75: 40, p90: 40, max: 40 },
      },
    }).join('\n');
    expect(gates).toContain(
      'pre-merge gates: 2 run (1 passed, 1 failed), 0 settled by the owner, 1 pending; held merges 70 min in all, ' +
        'median 30 min, p75 40 min, p90 40 min, max 40 min',
    );
  });

  it('prints rates as percent, the per-group split and the spreads', () => {
    const s: CycleStats = {
      ...empty,
      runs: { dev: 232, dev_lane: 140, test: 154, merge: 65 },
      merge_runs: {
        count: 65,
        per_week: 65,
        minutes: { median: 6.2, p75: 10.9, p90: 14.4, max: 23.6 },
        tasks_per_run: 1.14,
      },
      run_merges: {
        merges: 348,
        conflicts: 66,
        rate: 0.19,
        by_group: [{ group: 'dev_lane', merges: 137, conflicts: 46, rate: 0.336 }],
        by_dev_length: [{ bucket: '>80', min_minutes: 80, max_minutes: null, merges: 15, conflicts: 8, rate: 0.533 }],
      },
      review: {
        verified: 755,
        rejected: 41,
        rejection_rate: 0.052,
        hours_to_verified: { median: 1.02, p75: 1.6, p90: 2.47, max: 18.12 },
      },
      dev_runs: {
        ...empty.dev_runs,
        context_share: { runs: 228, median: 0.169, p75: 0.247, p90: 0.309, max: 0.366, median_8_plus_tasks: 0.241 },
      },
      fallback_merge_tasks: { count: 3, per_week: 3 },
    };
    const out = cycleLines(s);
    expect(out).toContain('work runs: 232 dev (140 in lanes), 154 test, 65 merge');
    expect(out.join('\n')).toContain('run-end merges: 348 merges, 66 conflicts (19 %)');
    expect(out.find((l) => l.includes('dev_lane'))).toMatch(/137 merges, 46 conflicts \(34 %\)/);
    expect(out.find((l) => l.includes('>80 min'))).toMatch(/15 merges, 8 conflicts \(53 %\)/);
    expect(out.join('\n')).toContain('hours median 1.02 h, p75 1.6 h, p90 2.47 h, max 18.12 h');
    expect(out.join('\n')).toContain('median 17 %, p90 31 %, max 37 %, median at 8+ tasks 24 %');
    expect(out).toContain('fallback merge tasks: 3 (3 per week)');
  });

  it('prints the hot files and footprint prediction quality (VM-1610)', () => {
    expect(cycleLines(empty)).toContain('footprints: not recorded yet (workflow v2)');
    const out = cycleLines({
      ...empty,
      footprints: {
        hot_files: ['docs/CONFIG.md', 'docs/SPEC.md'],
        parallel: {
          tasks: 12,
          sources: { paths: 3, text: 5, learned: 2, none: 2 },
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
    });
    expect(out).toContain('hot files (never in a footprint): docs/CONFIG.md, docs/SPEC.md (and lockfiles)');
    expect(out).toContain('footprints of 12 tasks merged per task: 3 paths, 5 text, 2 learned, 2 none');
    expect(out).toContain(
      'parallel pairs: 9 (3 without a footprint); overlap predicted 4, actual 3, both 2, missed 1, false alarms 2; precision 50 %, recall 67 %',
    );
  });

  it('prints the limited runs and the accounts that hit a limit (VM-1811)', () => {
    expect(cycleLines(empty).some((l) => l.startsWith('limited runs'))).toBe(false);
    const out = cycleLines({
      ...empty,
      limited_runs: {
        ended: 20,
        limited: 3,
        rate: 0.15,
        per_day: 0.43,
        per_week: 3,
        waits: 2,
        waited_minutes: 90,
        waited_minutes_per_day: 12.9,
        waited_minutes_per_week: 90,
        by_day: [],
        by_account: [
          { account_id: 'acc-1', ended: 12, limited: 3, waited_minutes: 90 },
          { account_id: null, ended: 8, limited: 0, waited_minutes: 0 },
        ],
      },
    });
    expect(out).toContain(
      'limited runs: 3 of 20 ended work runs (15 %), 0.43 per day, 3 per week; kept sessions waited 90 min in 2 waits (12.9 min per day)',
    );
    expect(out.at(-1)).toMatch(/^ {2}acc-1\s+3\/12 limited\s+waited 90 min$/);
  });
});

describe('vibem cycle show (task VM-1607)', () => {
  it('prints the filling and the testing cycle, or that there is none yet', () => {
    expect(cycleShowLines({ filling: null, testing: null })).toEqual([
      'no cycle yet (the first dev start opens cycle 1)',
    ]);
    const base = {
      id: 'c',
      project_id: 'p',
      size: 10,
      opened_at: '2026-12-12T01:00:00.000Z',
      full_at: null,
      test_started_at: null,
      done_at: null,
      closed_by: null,
    };
    const out = cycleShowLines({
      filling: { ...base, seq: 4, state: 'filling', tasks: { in_progress: 2, review: 1, verified: 0, total: 3 } },
      testing: {
        ...base,
        seq: 3,
        state: 'testing',
        closed_by: 'max_hours',
        tasks: { in_progress: 0, review: 4, verified: 2, total: 6 },
      },
    });
    // Cycles opened since VM-1786 have no size.
    expect(
      cycleShowLines({
        filling: {
          ...base,
          size: 0,
          seq: 5,
          state: 'filling',
          tasks: { in_progress: 1, review: 0, verified: 0, total: 1 },
        },
        testing: null,
      })[0],
    ).toBe('cycle 5  filling  1 tasks  in progress 1  review 0  verified 0  opened 2026-12-12T01:00:00.000Z');
    expect(out).toEqual([
      'cycle 4  filling  3/10 tasks  in progress 2  review 1  verified 0  opened 2026-12-12T01:00:00.000Z',
      'cycle 3  testing  6/10 tasks  in progress 0  review 4  verified 2  opened 2026-12-12T01:00:00.000Z  closed early: max_hours',
    ]);
  });
});

describe('scorecardLines (VM-1659)', () => {
  const card: ModelScorecard = {
    since: '2026-11-11T00:00:00.000Z',
    until: '2026-12-11T00:00:00.000Z',
    days: 30,
    min_verdicts: 30,
    rows: [],
    findings: [],
  };

  it('says so when no work run ended', () => {
    expect(scorecardLines(card)).toEqual([
      'window: 2026-11-11T00:00:00.000Z → 2026-12-11T00:00:00.000Z (30 days); findings need 30 verdicts per profile',
      'no ended work runs in the window',
    ]);
  });

  it('prints a row per profile and the findings', () => {
    const out = scorecardLines({
      ...card,
      rows: [
        {
          mode: 'test',
          model: 'claude-sonnet-5-5',
          effort: 'low',
          runs: 12,
          failed: 1,
          median_cost_usd: 0.4,
          window_share: 0.021,
          verdicts: 40,
          rejected: 4,
          rejection_rate: 0.1,
          reopened: 1,
          reopen_rate: 1 / 36,
        },
      ],
      findings: [
        {
          mode: 'test',
          cheaper: { model: 'claude-sonnet-5-5', effort: 'low' },
          reference: { model: 'claude-opus-5-5', effort: 'low' },
          verdicts: 40,
          cost_ratio: 0.13,
          text: 'test: claude-sonnet-5-5 low rejects as often as claude-opus-5-5 low',
        },
      ],
    });
    expect(out.slice(1)).toEqual([
      'test     claude-sonnet-5-5 low        runs 12 (1 failed)  median $0.40 (2.1 % of 5 h)  rejected 4/40 (10 %)  reopened 1 (3 %)',
      'finding: test: claude-sonnet-5-5 low rejects as often as claude-opus-5-5 low',
    ]);
  });
});
