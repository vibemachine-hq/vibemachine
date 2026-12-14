// Work cycle measures (task VM-1600, proposal VM-1592 §8): `vibem cycle stats` over GET /projects/:id/cycle/stats.
import type { CycleStats, CycleView, LimitedRuns, ModelScorecard, ProjectCycles } from '@vibem/shared';
import type { Command } from '../command.js';
import { line } from '../output.js';

const pct = (rate: number | null) => (rate === null ? '-' : `${Math.round(rate * 100)} %`);
const num = (n: number | null, unit = '') => (n === null ? '-' : `${n}${unit}`);
const spread = (
  s: { median: number | null; p75: number | null; p90: number | null; max: number | null },
  unit: string,
) =>
  s.median === null
    ? '-'
    : `median ${num(s.median, unit)}, p75 ${num(s.p75, unit)}, p90 ${num(s.p90, unit)}, max ${num(s.max, unit)}`;
const merges = (m: { merges: number; conflicts: number; rate: number | null }) =>
  `${m.merges} merges, ${m.conflicts} conflicts (${pct(m.rate)})`;
const LATER = 'not recorded yet (workflow v2)';

/** The text output of `vibem cycle stats`. */
export function cycleLines(s: CycleStats): string[] {
  const share = s.dev_runs.context_share;
  return [
    `window: ${s.window.since} → ${s.window.until} (${s.window.days} days)`,
    `work runs: ${s.runs.dev} dev (${s.runs.dev_lane} in lanes), ${s.runs.test} test, ${s.runs.merge} merge`,
    `merge runs: ${s.merge_runs.count} (${s.merge_runs.per_week} per week), ${num(s.merge_runs.tasks_per_run)} tasks each; minutes ${spread(s.merge_runs.minutes, '')}`,
    `run-end merges: ${merges(s.run_merges)}`,
    ...s.run_merges.by_group.map((g) => line(`  ${g.group}`, merges(g))),
    'conflicts by dev run length:',
    ...s.run_merges.by_dev_length.map((b) => line(`  ${b.bucket} min`, merges(b))),
    `review → verified: ${s.review.verified} verified, ${s.review.rejected} rejected (${pct(s.review.rejection_rate)}); hours ${spread(s.review.hours_to_verified, ' h')}`,
    `dev runs: ${s.dev_runs.runs}; minutes ${spread(s.dev_runs.minutes, '')}`,
    `tasks per dev run: mean ${num(s.dev_runs.tasks_per_run.mean)}, median ${num(s.dev_runs.tasks_per_run.median)}, max ${num(s.dev_runs.tasks_per_run.max)}`,
    `context at the end of dev runs (${share.runs} runs): ${share.median === null ? '-' : `median ${pct(share.median)}, p90 ${pct(share.p90)}, max ${pct(share.max)}, median at 8+ tasks ${pct(share.median_8_plus_tasks)}`}`,
    `gate sessions: ${s.gate_sessions.sessions}, ${s.gate_sessions.failed} failed (${s.gate_sessions.failed_per_week} per week)`,
    `released after failed/lost runs: ${s.released_after_failure.tasks} tasks from ${s.released_after_failure.failed_runs} runs (${num(s.released_after_failure.per_failed_run)} per run)`,
    `per-task merges: ${s.per_task_merges ? `${merges(s.per_task_merges)}, ${s.per_task_merges.attempts_over_one} with more than one attempt; latency ${spread(s.per_task_merges.latency_minutes, ' min')}` : LATER}`,
    `fallback merge tasks: ${s.fallback_merge_tasks ? `${s.fallback_merge_tasks.count} (${s.fallback_merge_tasks.per_week} per week)` : LATER}`,
    `cycle time (start → done): ${s.cycle_time_hours ? spread(s.cycle_time_hours, ' h') : '-'}`,
    `dev idle on a full cycle: ${s.dev_idle_minutes === null ? LATER : `${s.dev_idle_minutes} min`}`,
    `owner checks answered failed: ${s.owner_checks.answered ? `${s.owner_checks.failed} of ${s.owner_checks.answered} (${pct(s.owner_checks.failed_rate)})${s.owner_checks.by_verified_in.length ? `; by where the run checked first: ${s.owner_checks.by_verified_in.map((v) => `${v.verified_in} ${v.failed}/${v.answered}`).join(', ')}` : ''}` : 'none answered'}`,
    preGateLines(s.pre_merge_gates),
    ...footprintLines(s.footprints),
    ...(s.limited_runs ? limitedRunLines(s.limited_runs) : []),
  ];
}

/** Work runs that ended limited and limit waits of kept sessions (VM-1811), with the busiest accounts. */
export function limitedRunLines(l: LimitedRuns, names?: ReadonlyMap<string, string>): string[] {
  const who = (id: string | null) => (id ? (names?.get(id) ?? id) : 'no account');
  return [
    `limited runs: ${l.limited} of ${l.ended} ended work runs (${pct(l.rate)}), ${l.per_day} per day, ${l.per_week} per week; ` +
      `kept sessions waited ${l.waited_minutes} min in ${l.waits} waits (${l.waited_minutes_per_day} min per day)`,
    ...(l.by_account ?? [])
      .filter((a) => a.limited || a.waited_minutes)
      .map((a) => line(`  ${who(a.account_id)}`, `${a.limited}/${a.ended} limited`, `waited ${a.waited_minutes} min`)),
  ];
}

/** Pre-merge gates (VM-1700): results, owner overrides, pending holds and how long they held merges. */
export function preGateLines(g: CycleStats['pre_merge_gates']): string {
  const settled = g.gates + g.overridden;
  return (
    `pre-merge gates: ${g.gates} run (${g.passed} passed, ${g.failed} failed), ${g.overridden} settled by the owner, ` +
    `${g.pending} pending; held merges ${settled ? `${g.held_minutes_total} min in all, ${spread(g.held_minutes, ' min')}` : '-'}`
  );
}

/** Hot files and the footprint prediction quality (VM-1610). */
function footprintLines(f: CycleStats['footprints']): string[] {
  const p = f.parallel;
  return [
    `hot files (never in a footprint): ${f.hot_files.join(', ') || '-'} (and lockfiles)`,
    p
      ? `footprints of ${p.tasks} tasks merged per task: ${p.sources.paths} paths, ${p.sources.text} text, ` +
        `${p.sources.learned} learned, ${p.sources.none} none`
      : `footprints: ${LATER}`,
    ...(p
      ? [
          `parallel pairs: ${p.pairs} (${p.without_footprint} without a footprint); overlap predicted ${p.predicted}, ` +
            `actual ${p.actual}, both ${p.both}, missed ${p.missed}, false alarms ${p.false_alarms}; ` +
            `precision ${pct(p.precision)}, recall ${pct(p.recall)}`,
        ]
      : []),
  ];
}

/** The text output of `vibem cycle show` (VM-1607). */
export function cycleShowLines(c: ProjectCycles): string[] {
  const show = (v: CycleView) =>
    `cycle ${v.seq}  ${v.state}  ${v.size > 0 ? `${v.tasks.total}/${v.size}` : v.tasks.total} tasks  in progress ${v.tasks.in_progress}  ` +
    `review ${v.tasks.review}  verified ${v.tasks.verified}  opened ${v.opened_at}` +
    (v.closed_by ? `  closed early: ${v.closed_by}` : '');
  const out = [c.filling, c.testing].filter((v) => v !== null).map(show);
  return out.length ? out : ['no cycle yet (the first dev start opens cycle 1)'];
}

/** The text output of `vibem cycle models` (VM-1659). */
export function scorecardLines(c: ModelScorecard): string[] {
  const usd = (n: number | null) => (n === null ? '-' : `$${n.toFixed(2)}`);
  const share = (n: number | null) => (n === null ? '-' : `${(n * 100).toFixed(1)} %`);
  return [
    `window: ${c.since} → ${c.until} (${c.days} days); findings need ${c.min_verdicts} verdicts per profile`,
    ...(c.rows.length ? [] : ['no ended work runs in the window']),
    ...c.rows.map(
      (r) =>
        `${r.mode.padEnd(8)} ${`${r.model} ${r.effort}`.padEnd(28)} runs ${r.runs} (${r.failed} failed)  ` +
        `median ${usd(r.median_cost_usd)} (${share(r.window_share)} of 5 h)  ` +
        `rejected ${r.rejected}/${r.verdicts} (${pct(r.rejection_rate)})  reopened ${r.reopened} (${pct(r.reopen_rate)})`,
    ),
    ...c.findings.map((f) => `finding: ${f.text}`),
  ];
}

export const cycleCommands: readonly Command[] = [
  {
    path: ['cycle', 'show'],
    summary:
      'the filling work cycle and the one a test pass verifies: seq, state, size and its tasks in progress, in review and verified (VM-1607)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'the project (default $VIBEM_PROJECT)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const c = await ctx.call('getProjectCycle', { params: { id: project } });
      ctx.print(c, () => cycleShowLines(c));
    },
  },
  {
    path: ['cycle', 'stats'],
    summary:
      'work cycle measures of a project over the last days: merge runs, run-end merge conflicts by mode, lane and dev run length, review → verified, tasks and context per dev run, gate-session failures, tasks released after failed runs, hot files and footprint overlap predicted vs actual (VM-1610)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'the project (default $VIBEM_PROJECT)' },
      days: { type: 'string', value: '<n>', description: 'days back (default 7, max 90)' },
      until: { type: 'string', value: '<iso-time>', description: 'end of the window (default now)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const days = ctx.int('days', { min: 1, max: 90 });
      const until = ctx.str('until');
      const query = { ...(days ? { days } : {}), ...(until ? { until } : {}) };
      const s = await ctx.call('getCycleStats', {
        params: { id: project },
        ...(Object.keys(query).length ? { query: query as never } : {}),
      });
      ctx.print(s, () => cycleLines(s));
    },
  },
  {
    path: ['cycle', 'models'],
    summary:
      'model scorecard of a project per mode × model × effort: runs, failed runs, median cost and share of the 5 h window, rejection and reopen rates, and cheaper profiles judged as well as dearer ones (VM-1659)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'the project (default $VIBEM_PROJECT)' },
      days: { type: 'string', value: '<n>', description: 'days back (default 30, max 90)' },
      until: { type: 'string', value: '<iso-time>', description: 'end of the window (default now)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const days = ctx.int('days', { min: 1, max: 90 });
      const until = ctx.str('until');
      const query = { ...(days ? { days } : {}), ...(until ? { until } : {}) };
      const c = await ctx.call('getModelScorecard', {
        params: { id: project },
        ...(Object.keys(query).length ? { query: query as never } : {}),
      });
      ctx.print(c, () => scorecardLines(c));
    },
  },
];
