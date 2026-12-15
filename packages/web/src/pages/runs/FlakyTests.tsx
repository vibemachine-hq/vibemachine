/**
 * The flaky-test card (VM-1671, part of VM-1663) on the project Runs tab, below the model scorecard: the project's
 * flaky-test registry (`GET /projects/:id/flaky-tests`) over the last 30 days — reports per day as a bar trend, the
 * tests most often flaky with their linked task, quarantined ones marked, and the owner's quarantine toggle
 * (`PATCH /projects/:id/flaky-tests/:fid`). Collapsed to a one-line summary like the work cycle card.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FLAKY_TREND_DAYS, type FlakyTest } from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { Card } from '../../ui/kit.js';
import { TaskRef } from '../../ui/TaskRef.js';

const DAY_MS = 86_400_000;
/** Tests listed when expanded. */
export const FLAKY_TOP = 10;
export const flakyKey = (projectId: string) => ['flaky-tests', projectId] as const;

export interface FlakyDay {
  /** `YYYY-MM-DD` (UTC). */
  day: string;
  reports: number;
}

export interface FlakyWindow {
  /** One entry per day, oldest first, `FLAKY_TREND_DAYS` of them ending today. */
  days: FlakyDay[];
  /** Tests reported in the window, most reports first (then the latest report). */
  tests: { test: FlakyTest; reports: number }[];
  reports: number;
  quarantined: number;
}

/** Reports per day and per test in the `FLAKY_TREND_DAYS` days up to `now` (UTC days). */
export function flakyWindow(items: readonly FlakyTest[], now: number): FlakyWindow {
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const first = today - (FLAKY_TREND_DAYS - 1) * DAY_MS;
  const days: FlakyDay[] = Array.from({ length: FLAKY_TREND_DAYS }, (_, i) => ({
    day: new Date(first + i * DAY_MS).toISOString().slice(0, 10),
    reports: 0,
  }));
  const tests: FlakyWindow['tests'] = [];
  for (const test of items) {
    let reports = 0;
    for (const at of test.seen) {
      const i = Math.floor((Date.parse(at) - first) / DAY_MS);
      if (i < 0 || i >= FLAKY_TREND_DAYS) continue;
      days[i]!.reports += 1;
      reports += 1;
    }
    if (reports) tests.push({ test, reports });
  }
  tests.sort((a, b) => b.reports - a.reports || b.test.last_seen_at.localeCompare(a.test.last_seen_at));
  return {
    days,
    tests,
    reports: tests.reduce((n, t) => n + t.reports, 0),
    quarantined: items.filter((t) => t.quarantined).length,
  };
}

/** "7 reports of 3 tests · 1 quarantined", or that nothing flaked. */
export function flakySummary(w: FlakyWindow): string {
  const q = w.quarantined ? ` · ${w.quarantined} quarantined` : '';
  if (!w.reports) return `no flaky tests${q}`;
  const n = w.tests.length;
  return `${w.reports} report${w.reports === 1 ? '' : 's'} of ${n} test${n === 1 ? '' : 's'}${q}`;
}

/** Reports per day: one bar per day on a shared baseline, the count on hover. */
export function FlakyTrend({ days }: { days: FlakyDay[] }) {
  const max = Math.max(1, ...days.map((d) => d.reports));
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-1">
      <figcaption className="text-[12px] text-tx3">{`Reports per day, last ${days.length} days`}</figcaption>
      <div
        className="flex h-12 min-w-0 items-end gap-0.5 border-b border-bd"
        role="img"
        aria-label={`Reports per day: ${
          days
            .filter((d) => d.reports)
            .map((d) => `${d.day} ${d.reports}`)
            .join(', ') || 'none'
        }`}
      >
        {days.map((d) => (
          <div
            key={d.day}
            className="group relative flex h-full min-w-0 flex-1 items-end"
            title={`${d.day}: ${d.reports}`}
          >
            {d.reports ? (
              <div
                className="w-full rounded-t-[2px] bg-ac group-hover:opacity-80"
                style={{ height: `${Math.max(8, (d.reports / max) * 100)}%` }}
                data-testid="flaky-bar"
              />
            ) : null}
          </div>
        ))}
      </div>
      <div className="flex justify-between text-[11px] text-tx3">
        <span>{days[0]?.day.slice(5)}</span>
        <span>today</span>
      </div>
    </figure>
  );
}

function QuarantineToggle({ projectId, test }: { projectId: string; test: FlakyTest }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (quarantined: boolean) =>
      api.ops.updateFlakyTest({ params: { id: projectId, fid: test.id }, body: { quarantined } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: flakyKey(projectId) }),
  });
  return (
    <span className="flex shrink-0 flex-col items-end gap-0.5">
      <button
        type="button"
        disabled={m.isPending}
        onClick={() => m.mutate(!test.quarantined)}
        className="h-7 rounded-md border border-bd px-2 text-[12px] hover:bg-s2 disabled:opacity-60 max-md:h-11"
        aria-label={`${test.quarantined ? 'Lift quarantine of' : 'Quarantine'} ${test.name}`}
      >
        {test.quarantined ? 'Lift quarantine' : 'Quarantine'}
      </button>
      {m.error ? (
        <span role="alert" className="text-[11px] text-red">
          {errorMessage(m.error)}
        </span>
      ) : null}
    </span>
  );
}

/** The tests most often flaky in the window, with their task, quarantine mark and (owner) toggle. */
export function FlakyList({ projectId, w, owner }: { projectId: string; w: FlakyWindow; owner: boolean }) {
  if (!w.tests.length) return <p className="text-[12px] text-tx3">No test failed and passed on the rerun.</p>;
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-bd" aria-label="Flaky tests">
      {w.tests.slice(0, FLAKY_TOP).map(({ test, reports }) => (
        <li key={test.id} className="flex min-w-0 items-start gap-3 py-2" data-testid="flaky-test">
          <div className="min-w-0 flex-1 text-[12px]">
            <p className="font-medium break-words text-tx [overflow-wrap:anywhere]">{test.name}</p>
            <p className="font-mono text-[11px] break-all text-tx3">{test.file}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-tx2">
              <span>{`${reports} in ${FLAKY_TREND_DAYS} days · ${test.occurrences} in all`}</span>
              {test.task_key ? <TaskRef taskKey={test.task_key} /> : null}
              {test.quarantined ? (
                <span
                  className="rounded-sm border border-yellow/50 px-1 text-[11px] text-tx"
                  title={test.quarantine_reason ?? undefined}
                >
                  quarantined
                </span>
              ) : null}
            </p>
          </div>
          {owner ? <QuarantineToggle projectId={projectId} test={test} /> : null}
        </li>
      ))}
    </ul>
  );
}

export function FlakyTestsCard({ projectId, now = Date.now }: { projectId: string; now?: () => number }) {
  const [open, setOpen] = useState(false);
  const owner = useMe().data?.scope === 'owner';
  const q = useQuery({
    queryKey: flakyKey(projectId),
    queryFn: () => api.ops.listFlakyTests({ params: { id: projectId }, query: { limit: 500 } as never }),
    staleTime: 5 * 60_000,
  });
  const w = q.data ? flakyWindow(q.data.items, now()) : null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Card>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 text-start hover:bg-s2"
        data-testid="flaky-tests"
      >
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-[650]">
          <Chevron size={14} aria-hidden="true" className="text-tx3" />
          {`Flaky tests · last ${FLAKY_TREND_DAYS} days`}
        </span>
        <span className="min-w-0 text-[12px] text-tx2">
          {q.error ? errorMessage(q.error) : w ? flakySummary(w) : '…'}
        </span>
      </button>
      {open && w ? (
        <div className="flex min-w-0 flex-col gap-3 border-t border-bd px-4 py-3">
          <FlakyTrend days={w.days} />
          <FlakyList projectId={projectId} w={w} owner={owner} />
        </div>
      ) : null}
    </Card>
  );
}
