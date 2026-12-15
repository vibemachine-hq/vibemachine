/**
 * The work cycle metrics card (VM-1649, proposal VM-1592 §7 "Insights: the metrics card", §8 measures) on the project
 * Runs tab: `GET /projects/:id/cycle/stats?days=7`, collapsed to a one-line summary and expandable to every measure.
 * Measures not recorded yet (workflow v1 windows) read "not recorded yet", empty spreads "—".
 */
import { useQuery } from '@tanstack/react-query';
import type { CycleStats } from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Card } from '../../ui/kit.js';

export const CYCLE_DAYS = 7;
export const cycleStatsKey = (projectId: string) => ['cycle', projectId, 'stats', CYCLE_DAYS] as const;

const pct = (rate: number | null) => (rate === null ? '—' : `${Math.round(rate * 100)} %`);
const LATER = 'not recorded yet';
const merges = (m: { merges: number; conflicts: number; rate: number | null }) =>
  m.merges ? `${pct(m.rate)} conflicts (${m.conflicts} of ${m.merges})` : 'none';
const hours = (s: { median: number | null; p90: number | null }) =>
  s.median === null ? '—' : `median ${s.median} h, p90 ${s.p90} h`;

/** One-line summary: the merge conflict rate (per task once recorded), review → verified and cycle time. */
export function cycleSummary(s: CycleStats): string {
  const conflicts = s.per_task_merges
    ? `per-task merge conflicts ${pct(s.per_task_merges.rate)}`
    : `run-end merge conflicts ${pct(s.run_merges.rate)}`;
  const review =
    s.review.hours_to_verified.median === null ? null : `review → verified ${s.review.hours_to_verified.median} h`;
  const cycle = s.cycle_time_hours?.median != null ? `cycle time ${s.cycle_time_hours.median} h` : null;
  return [conflicts, review, cycle].filter(Boolean).join(' · ');
}

/** `3 run (2 passed, 1 failed) · held median 40 min, 2 h in all · 1 pending`; `none` without gates. */
export function preGateValue(g: CycleStats['pre_merge_gates']): string {
  const parts: string[] = [];
  if (g.gates) parts.push(`${g.gates} run (${g.passed} passed, ${g.failed} failed)`);
  if (g.overridden) parts.push(`${g.overridden} settled by the owner`);
  if (g.held_minutes.median !== null) {
    const total =
      g.held_minutes_total >= 120 ? `${Math.round(g.held_minutes_total / 6) / 10} h` : `${g.held_minutes_total} min`;
    parts.push(`held median ${g.held_minutes.median} min, ${total} in all`);
  }
  if (g.pending) parts.push(`${g.pending} pending`);
  return parts.join(' · ') || 'none';
}

/** Every measure as label / value rows (§8 order). */
export function cycleRows(s: CycleStats): { label: string; value: string }[] {
  const p = s.footprints.parallel;
  const tasks = s.dev_runs.tasks_per_run;
  return [
    { label: 'Run-end merges', value: merges(s.run_merges) },
    { label: 'Per-task merges', value: s.per_task_merges ? merges(s.per_task_merges) : LATER },
    {
      label: 'Fallback merge tasks',
      value: s.fallback_merge_tasks
        ? `${s.fallback_merge_tasks.count} (${s.fallback_merge_tasks.per_week} per week)`
        : LATER,
    },
    {
      label: 'Review → verified',
      value: `${hours(s.review.hours_to_verified)} · ${s.review.verified} verified, ${s.review.rejected} rejected`,
    },
    { label: 'Cycle time (start → done)', value: s.cycle_time_hours ? hours(s.cycle_time_hours) : '—' },
    {
      label: 'Dev runs',
      value: s.dev_runs.runs
        ? `${s.dev_runs.runs} · median ${s.dev_runs.minutes.median ?? '—'} min · ${tasks.mean ?? '—'} tasks each`
        : 'none',
    },
    {
      label: 'Gate sessions',
      value: s.gate_sessions.sessions ? `${s.gate_sessions.sessions}, ${s.gate_sessions.failed} failed` : 'none',
    },
    {
      // VM-1700: pre-merge gate results and how long their holds kept merges back.
      label: 'Pre-merge gates',
      value: preGateValue(s.pre_merge_gates),
    },
    {
      label: 'Owner checks failed',
      value: s.owner_checks.answered
        ? `${pct(s.owner_checks.failed_rate)} (${s.owner_checks.failed} of ${s.owner_checks.answered})${
            s.owner_checks.by_verified_in.length
              ? ` · ${s.owner_checks.by_verified_in
                  .map((v) => `${v.verified_in.replace('_', ' ')} ${v.failed}/${v.answered}`)
                  .join(', ')}`
              : ''
          }`
        : 'none answered',
    },
    {
      label: 'Hot files',
      value: `${s.footprints.hot_files.join(', ') || '—'} and lockfiles`,
    },
    {
      label: 'Footprint predictions',
      value: !p
        ? LATER
        : p.pairs
          ? `precision ${pct(p.precision)}, recall ${pct(p.recall)} over ${p.pairs} parallel pair${p.pairs === 1 ? '' : 's'}`
          : 'no parallel tasks yet',
    },
  ];
}

export function CycleMetricsCard({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: cycleStatsKey(projectId),
    queryFn: () => api.ops.getCycleStats({ params: { id: projectId }, query: { days: CYCLE_DAYS } as never }),
    staleTime: 5 * 60_000,
  });
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Card>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 text-start hover:bg-s2"
        data-testid="cycle-metrics"
      >
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-[650]">
          <Chevron size={14} aria-hidden="true" className="text-tx3" />
          {`Work cycle · last ${CYCLE_DAYS} days`}
        </span>
        <span className="min-w-0 text-[12px] text-tx2">
          {q.error ? errorMessage(q.error) : q.data ? cycleSummary(q.data) : '…'}
        </span>
      </button>
      {open && q.data ? (
        <dl className="grid grid-cols-[minmax(0,13rem)_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-bd px-4 py-3 text-[12px] max-md:grid-cols-1 max-md:gap-y-0">
          {cycleRows(q.data).map((r) => (
            <div key={r.label} className="contents">
              <dt className="text-tx3 max-md:mt-1.5">{r.label}</dt>
              <dd className="min-w-0 break-words text-tx">{r.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </Card>
  );
}
