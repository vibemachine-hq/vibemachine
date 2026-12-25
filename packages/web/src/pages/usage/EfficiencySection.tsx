/**
 * Usage page › efficiency (task VM-1010, SPEC §17.8.1) from `GET /usage/efficiency` for the range: cache share and
 * what caching saved, wasted spend by reason with the runs behind it (linked), the cost per finished task (median,
 * mean, by type) and per day as a trend, and tasks done / verified / merged per day.
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UsageEfficiency, WasteReason } from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { tokens, usd } from '../../ui/format.js';
import { CsvButton, csvName } from '../../ui/csv.js';
import { Kpi, Card, CardHeader, ModePill, Note, QueryLoadError } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { runHref, useProjectMap } from '../../ui/projects.js';
import { Delta, movingWindow, windowQuery, type UsageWindow } from './period.js';
import { shareLabel, type PeriodProps } from './SpendSection.js';

export const efficiencyKey = (win: UsageWindow, project: string | null) =>
  ['usage', 'efficiency', win.since, win.until, project] as const;

function useEfficiency(win: UsageWindow, project: string | null) {
  const client = useQueryClient();
  return useQuery({
    queryKey: efficiencyKey(win, project),
    queryFn: () =>
      api.ops.getUsageEfficiency({
        query: { ...windowQuery(win), ...(project ? { project } : {}) },
      }) as Promise<UsageEfficiency>,
    ...movingWindow<UsageEfficiency>(client, win, project),
  });
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const pct = (n: number) => `${Math.round(n * 100)}%`;

const REASON_LABEL: Record<WasteReason, string> = {
  failed: 'Failed runs',
  stopped: 'Stopped runs',
  lost: 'Lost runs',
  returned: 'Returned from review',
};
const REASON_SHORT: Record<WasteReason, string> = {
  failed: 'failed',
  stopped: 'stopped',
  lost: 'lost',
  returned: 'returned',
};

type Day = UsageEfficiency['throughput'][number];

/** Work cost per task done that day (null on a day without a done task). */
export function costPerDone(d: Pick<Day, 'work_usd' | 'done'>): number | null {
  return d.done > 0 ? d.work_usd / d.done : null;
}

/** `25 Nov` from `2026-11-25` (UTC days). */
export function dayLabel(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** Points of a line over the days (x = day centre); null values break it into segments. */
export function trendSegments(values: (number | null)[], max: number, w: number, h: number): string[] {
  const n = values.length;
  const out: string[] = [];
  let cur: string[] = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (cur.length) out.push(cur.join(' '));
      cur = [];
      return;
    }
    const x = ((i + 0.5) / n) * w;
    const y = h - (max > 0 ? (v / max) * h : 0);
    cur.push(`${cur.length ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (cur.length) out.push(cur.join(' '));
  return out;
}

/**
 * Draws one trend line (VM-1241): its segments as lines, and a value with no neighbour — a bare `M x,y`, which draws
 * nothing — as a dot (a zero-length segment with round caps; the stroke does not scale, so it stays round in the
 * stretched chart).
 */
function TrendLine({
  segments,
  stroke,
  dashed,
  id,
}: {
  segments: string[];
  stroke: string;
  dashed?: boolean;
  id: string;
}) {
  return (
    <>
      {segments.map((d, i) =>
        d.includes('L') ? (
          <path
            key={`${id}${i}`}
            d={d}
            fill="none"
            stroke={stroke}
            strokeWidth={2}
            strokeDasharray={dashed ? '5 3' : undefined}
            vectorEffect="non-scaling-stroke"
          />
        ) : (
          <path
            key={`${id}${i}`}
            d={`${d} l0,0`}
            fill="none"
            stroke={stroke}
            strokeWidth={7}
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            data-testid="trend-dot"
          />
        ),
      )}
    </>
  );
}

type Eff = UsageEfficiency | undefined;
const doneOf = (x: Eff) => (x ? x.throughput.reduce((a, d) => a + d.done, 0) : null);

function WastedKpi({ e, before, vs, label }: { e: Eff; before: Eff; vs: string; label: string }) {
  return (
    <Kpi
      label={label}
      value={e ? usd(e.wasted.cost_usd) : '…'}
      delta={<Delta cur={e?.wasted.cost_usd} prev={before?.wasted.cost_usd} format={usd} good="down" vs={vs} />}
      sub={
        e
          ? `${shareLabel(e.wasted.share)} of work · ${e.wasted.failed.runs + e.wasted.returned.runs} ${e.wasted.failed.runs + e.wasted.returned.runs === 1 ? 'run' : 'runs'}`
          : null
      }
      wrap
    />
  );
}

function CostPerTaskKpi({ e, before, vs, label }: { e: Eff; before: Eff; vs: string; label: string }) {
  return (
    <Kpi
      label={label}
      value={e ? (e.finished_tasks.count ? usd(e.finished_tasks.median_usd) : '—') : '…'}
      delta={
        e?.finished_tasks.count && before?.finished_tasks.count ? (
          <Delta
            cur={e.finished_tasks.median_usd}
            prev={before.finished_tasks.median_usd}
            format={usd}
            good="down"
            vs={vs}
          />
        ) : null
      }
      sub={
        e
          ? e.finished_tasks.count
            ? `median · mean ${usd(e.finished_tasks.mean_usd)} · ${e.finished_tasks.count} ${e.finished_tasks.count === 1 ? 'task' : 'tasks'}`
            : 'no task finished'
          : null
      }
      wrap
    />
  );
}

function TasksDoneTile({ e, before, vs, plain }: { e: Eff; before: Eff; vs: string; plain: boolean }) {
  const done = doneOf(e) ?? 0;
  const verified = e ? e.throughput.reduce((a, d) => a + d.verified, 0) : 0;
  const merged = e ? e.throughput.reduce((a, d) => a + d.merged, 0) : 0;
  return (
    <Kpi
      label="Tasks done"
      value={e ? done : '…'}
      delta={<Delta cur={e ? done : null} prev={doneOf(before)} format={String} good="up" vs={vs} />}
      sub={
        e
          ? plain
            ? `${verified} checked · ${merged} added to the code`
            : `${verified} verified · ${merged} merged`
          : null
      }
      wrap
    />
  );
}

export function EfficiencySection({ win, prev, vs, slug, project }: PeriodProps) {
  const q = useEfficiency(win, project);
  // The previous period of the same length, for the deltas (VM-1012).
  const before = useEfficiency(prev, project).data;
  const e = q.data;
  if (q.error && !e) return <QueryLoadError what="the efficiency figures" q={q} />;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Efficiency" data-testid="usage-efficiency">
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <Kpi
          label="Cache reads"
          value={e ? shareLabel(e.cache.share) : '…'}
          delta={<Delta cur={e?.cache.share} prev={before?.cache.share} format={pct} good="up" vs={vs} />}
          sub={
            e ? (
              <span title={`${tokens(e.cache.cache_read)} cache-read tokens of all input`}>
                {`${usd(e.cache.savings_usd)} saved`}
                {e.cache.unpriced_models.length ? ` · ${e.cache.unpriced_models.length} unpriced` : ''}
              </span>
            ) : null
          }
          wrap
        />
        <WastedKpi e={e} before={before} vs={vs} label="Wasted spend" />
        <CostPerTaskKpi e={e} before={before} vs={vs} label="Cost per finished task" />
        <TasksDoneTile e={e} before={before} vs={vs} plain={false} />
      </div>
      {e ? (
        <div className="grid min-w-0 items-start gap-3 min-[1100px]:grid-cols-2">
          {/* Run ends fills the room under Per day beside the longer Wasted spend (VM-2777). */}
          <div className="flex min-w-0 flex-col gap-3">
            <Trend e={e} slug={slug} />
            <RunEnds e={e} />
          </div>
          <Wasted e={e} slug={slug} />
        </div>
      ) : null}
    </section>
  );
}

/** Simple mode's Tasks done figure beside Cost and Runs (VM-2205), in plain words. */
export function TasksDoneKpi({ win, prev, vs, project }: Pick<PeriodProps, 'win' | 'prev' | 'vs' | 'project'>) {
  const e = useEfficiency(win, project).data;
  const before = useEfficiency(prev, project).data;
  return <TasksDoneTile e={e} before={before} vs={vs} plain />;
}

/**
 * Simple mode's efficiency details (VM-2205), for the Usage page's Details fold: spend on failed work and the average
 * cost of a finished task as figures (after `lead`, the Tokens figure), then the per-day chart and the failed work.
 * No cache reads and no run ends.
 */
export function EfficiencyDetails({ win, prev, vs, slug, project, lead }: PeriodProps & { lead?: ReactNode }) {
  const q = useEfficiency(win, project);
  const before = useEfficiency(prev, project).data;
  const e = q.data;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Efficiency" data-testid="usage-efficiency">
      <div className="grid grid-cols-3 gap-3 max-lg:grid-cols-2">
        {lead}
        <WastedKpi e={e} before={before} vs={vs} label="Spent on failed work" />
        <CostPerTaskKpi e={e} before={before} vs={vs} label="Average cost of a finished task" />
      </div>
      {q.error && !e ? <QueryLoadError what="the efficiency figures" q={q} /> : null}
      {e ? (
        <div className="grid min-w-0 items-start gap-3 min-[1100px]:grid-cols-2">
          <Trend e={e} slug={slug} />
          <Wasted e={e} slug={slug} />
        </div>
      ) : null}
    </section>
  );
}

const W = 600;
const H = 96;

/**
 * The line above the per-day charts: the range at rest, the hovered day's values over it (VM-1741). The hovered line
 * overlays the charts below instead of taking room: in the flow it wrapped to more lines than the range it replaces,
 * the card grew and every card below jumped. The range stays in the flow (invisible) and keeps the height.
 */
export function HoverLine({ rest, hover }: { rest: string; hover: string | null }) {
  return (
    <div className="relative min-h-5 font-mono text-[12px] text-tx2 tabular-nums" aria-live="polite">
      <span className={hover !== null ? 'invisible' : undefined}>{rest}</span>
      {hover !== null ? (
        <span
          className="pointer-events-none absolute -inset-x-2 -top-1 z-10 rounded-md border border-bd bg-s1 px-2 py-1 shadow-md"
          data-testid="usage-day-readout"
        >
          {hover}
        </span>
      ) : null}
    </div>
  );
}

function Trend({ e, slug }: { e: UsageEfficiency; slug: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const days = e.throughput;
  const perDone = days.map(costPerDone);
  const median = days.map((d) => (d.done > 0 ? d.done_median_usd : null));
  const maxUsd = Math.max(0, ...perDone.map((v) => v ?? 0), ...median.map((v) => v ?? 0));
  const maxDone = Math.max(0, ...days.map((d) => d.done));
  const bw = W / Math.max(1, days.length);
  const h = hover !== null ? days[hover] : undefined;
  const pick = (ev: React.PointerEvent<SVGSVGElement>) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const i = Math.floor(((ev.clientX - r.left) / r.width) * days.length);
    setHover(i >= 0 && i < days.length ? i : null);
  };
  return (
    <Card>
      <CardHeader
        title="Per day"
        right={
          <>
            <span className="text-tx3">UTC days</span>
            <CsvButton
              what="the cost and tasks per day"
              name={csvName('usage', 'per-day', slug)}
              rows={() => [
                [
                  'day',
                  'work_cost_usd',
                  'done',
                  'verified',
                  'merged',
                  'cost_per_done_usd',
                  'done_median_usd',
                  'done_mean_usd',
                ],
                ...days.map((d) => {
                  const per = costPerDone(d);
                  return [
                    d.day,
                    r6(d.work_usd),
                    d.done,
                    d.verified,
                    d.merged,
                    per === null ? null : r6(per),
                    d.done ? r6(d.done_median_usd) : null,
                    d.done ? r6(d.done_mean_usd) : null,
                  ];
                }),
              ]}
            />
          </>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3">
        <HoverLine
          rest={`${dayLabel(days[0]?.day ?? e.since.slice(0, 10))} – ${dayLabel(days.at(-1)?.day ?? e.until.slice(0, 10))}`}
          hover={
            h
              ? `${dayLabel(h.day)}: ${h.done} done · ${h.verified} verified · ${h.merged} merged · work ${usd(h.work_usd)}${
                  h.done
                    ? ` · ${usd(h.work_usd / h.done)} per done task · median finished ${usd(h.done_median_usd)}`
                    : ''
                }`
              : null
          }
        />
        {/* Tasks done per day. */}
        <div>
          <div className="mb-1 text-[12px] text-tx2">Tasks done</div>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className="h-[96px] w-full"
            role="img"
            aria-label={`Tasks done per day: ${days.reduce((a, d) => a + d.done, 0)} in total, at most ${maxDone} a day`}
            onPointerMove={pick}
            onPointerLeave={() => setHover(null)}
            data-testid="usage-done-chart"
          >
            <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--bd)" />
            {days.map((d, i) => {
              const bh = maxDone > 0 ? (d.done / maxDone) * (H - 4) : 0;
              return (
                <rect
                  key={d.day}
                  x={i * bw + bw * 0.15}
                  width={Math.max(1, bw * 0.7)}
                  y={H - bh}
                  height={bh}
                  rx={Math.min(4, bw * 0.2)}
                  fill="var(--blue)"
                  opacity={hover === null || hover === i ? 1 : 0.55}
                />
              );
            })}
          </svg>
        </div>
        {/* Cost per finished task: median of the tasks done that day, and the day's work cost per done task. */}
        <div>
          <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-tx2">
            <span>Cost per finished task</span>
            <span className="flex items-center gap-1.5">
              <svg width="16" height="6" aria-hidden="true">
                <line x1="0" x2="16" y1="3" y2="3" stroke="var(--blue)" strokeWidth="2" />
              </svg>
              median of the tasks done
            </span>
            <span className="flex items-center gap-1.5">
              <svg width="16" height="6" aria-hidden="true">
                <line x1="0" x2="16" y1="3" y2="3" stroke="var(--ac)" strokeWidth="2" strokeDasharray="4 3" />
              </svg>
              the day's work per done task
            </span>
          </div>
          {maxUsd > 0 ? (
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="h-[96px] w-full overflow-visible"
              role="img"
              aria-label={`Cost per finished task per day, at most ${usd(maxUsd)}`}
              onPointerMove={pick}
              onPointerLeave={() => setHover(null)}
              data-testid="usage-cost-trend"
            >
              <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--bd)" />
              {hover !== null ? (
                <line
                  x1={(hover + 0.5) * bw}
                  x2={(hover + 0.5) * bw}
                  y1={0}
                  y2={H}
                  stroke="var(--tx3)"
                  strokeDasharray="2 3"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              <TrendLine id="m" segments={trendSegments(median, maxUsd, W, H - 4)} stroke="var(--blue)" />
              <TrendLine id="p" segments={trendSegments(perDone, maxUsd, W, H - 4)} stroke="var(--ac)" dashed />
            </svg>
          ) : (
            <Note>No task finished in this range.</Note>
          )}
        </div>
        {e.finished_tasks.by_type.length ? (
          <table className="w-full border-collapse text-[13px]" data-testid="usage-finished-by-type">
            <thead>
              <tr className="border-b border-bd">
                <th className={TH}>Type</th>
                <th className={`${TH} text-right`}>Tasks</th>
                <th className={`${TH} text-right`}>Median</th>
                <th className={`${TH} text-right`}>Mean</th>
                <th className={`${TH} text-right max-md:hidden`}>Total</th>
              </tr>
            </thead>
            <tbody>
              {e.finished_tasks.by_type.map((t) => (
                <tr key={t.type} className="border-b border-bd last:border-b-0">
                  <td className={TD}>{t.type}</td>
                  <td className={`${TD} ${NUM}`}>{t.count}</td>
                  <td className={`${TD} ${NUM}`}>{usd(t.median_usd)}</td>
                  <td className={`${TD} ${NUM}`}>{usd(t.mean_usd)}</td>
                  <td className={`${TD} ${NUM} max-md:hidden`}>{usd(t.total_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </Card>
  );
}

function Wasted({ e, slug }: { e: UsageEfficiency; slug: string }) {
  const projects = useProjectMap();
  const reasons = e.wasted.reasons.filter((r) => r.runs > 0);
  const max = Math.max(0, ...reasons.map((r) => r.cost_usd));
  const simple = useKitMode() === 'simple';
  return (
    <Card>
      <CardHeader
        title={simple ? 'Spent on failed work' : 'Wasted spend'}
        right={
          <>
            <span className="text-tx3 max-md:hidden">failed, stopped or lost runs; tasks returned from review</span>
            <CsvButton
              what="the wasted spend"
              name={csvName('usage', 'wasted', slug)}
              rows={() => [
                ['run_id', 'project', 'mode', 'status', 'reason', 'task', 'cost_usd'],
                ...e.wasted.runs.map((w) => [
                  w.run_id,
                  (w.project_id && projects.get(w.project_id)?.name) ?? null,
                  w.mode,
                  w.status,
                  w.reason,
                  w.task?.key ?? null,
                  r6(w.cost_usd),
                ]),
              ]}
            />
          </>
        }
        wrap
      />
      {reasons.length === 0 ? (
        <Note>No wasted spend in this range.</Note>
      ) : (
        <>
          <ul className="flex flex-col gap-2 px-4 py-3" data-testid="usage-waste-reasons">
            {reasons.map((r) => (
              <li
                key={r.reason}
                className="grid grid-cols-[150px_1fr_auto] items-center gap-3 text-[13px] max-md:grid-cols-[1fr_auto]"
              >
                <span className="truncate">{REASON_LABEL[r.reason]}</span>
                <span className="h-2 max-md:hidden" aria-hidden="true">
                  <span
                    className="block h-full rounded-r-[4px]"
                    style={{
                      width: `${max > 0 ? Math.max(1.5, (r.cost_usd / max) * 100) : 0}%`,
                      background: 'var(--red)',
                    }}
                  />
                </span>
                <span className="font-mono text-[12px] tabular-nums">
                  {usd(r.cost_usd)}
                  <span className="ml-2 text-tx3">
                    {r.runs} {r.runs === 1 ? 'run' : 'runs'}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <ul className="divide-y divide-bd border-t border-bd" data-testid="usage-wasted-runs">
            {e.wasted.runs.map((w) => {
              const p = w.project_id ? projects.get(w.project_id) : undefined;
              const href = runHref(p, w.run_id);
              const base = p ? `/projects/${encodeURIComponent(p.slug)}` : null;
              return (
                <li key={w.run_id} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-[13px]">
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    {w.mode ? <ModePill mode={w.mode} /> : null}
                    {href ? (
                      <Link to={href} className="min-w-0 truncate hover:underline">
                        {p ? p.name : 'Run'}
                        <span className="ml-1.5 font-mono text-[12px] text-tx3">
                          …{w.run_id.slice(-6).toLowerCase()}
                        </span>
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate text-tx3">Deleted run</span>
                    )}
                    {w.task && base ? (
                      <EntityLink
                        to={p && !p.internal ? { kind: 'task', project: p.slug, key: w.task.key } : null}
                        className="shrink-0 font-mono text-[12px] text-tx2"
                      >
                        {w.task.key}
                      </EntityLink>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-3 font-mono text-[12px] tabular-nums">
                    <span className="text-tx3">{REASON_SHORT[w.reason]}</span>
                    <span className="w-[64px] text-right">{usd(w.cost_usd)}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}

/** End reason groups for people (VM-1681). */
const END_LABEL: Record<UsageEfficiency['ends'][number]['reason'], string> = {
  'context limit': 'context limit',
  'context critical': 'context critical',
  other: '',
};

/**
 * How the ended work runs ended (VM-1681): per status and end reason group; runs that ended at their context warning
 * ("context limit", VM-1679) get a row of their own.
 */
function RunEnds({ e }: { e: UsageEfficiency }) {
  const total = e.ends.reduce((n, r) => n + r.runs, 0);
  return (
    <Card>
      <CardHeader
        title="Run ends"
        right={<span className="text-tx3 max-md:hidden">ended work runs by status and reason</span>}
        wrap
      />
      {total === 0 ? (
        <Note>No work run ended in this range.</Note>
      ) : (
        <table className="w-full text-[13px]" data-testid="usage-run-ends">
          <thead>
            <tr>
              <th className={TH}>Status</th>
              <th className={TH}>Reason</th>
              <th className={`${TH} text-right`}>Runs</th>
              <th className={`${TH} text-right`}>Cost</th>
            </tr>
          </thead>
          <tbody>
            {e.ends.map((r) => (
              <tr key={`${r.status} ${r.reason}`} className="border-t border-bd">
                <td className={TD}>{r.status}</td>
                <td className={`${TD} text-tx2`}>{END_LABEL[r.reason] || '—'}</td>
                <td className={`${TD} ${NUM}`}>{r.runs}</td>
                <td className={`${TD} ${NUM}`}>{usd(r.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const TH = 'px-2 py-1.5 text-[12px] font-medium text-tx3';
const TD = 'px-2 py-1.5 align-middle';
const NUM = 'text-right font-mono tabular-nums';
