/**
 * The Usage page's node section (task VM-1011, SPEC §17.8): per node four small charts over the page's range from
 * `GET /usage/nodes` — CPU, memory used vs reserved by runs (the gap placement leaves, VM-947), disk and the runs
 * running at once. One crosshair per node: hovering (or touching) any of its charts shows the bucket's values in all
 * four and lists the runs that were active in it, as long as the mouse is on the card or its list; a click keeps the
 * bucket (VM-2669).
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { NodeUsage, NodeUsageQuery, NodeUsageReport, NodeUsageRun, NodeUsageSample } from '@vibem/shared';
import { useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { CsvButton, csvName, type CsvCell } from '../../ui/csv.js';
import { Card, CardHeader, ModePill, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { movingWindow } from './period.js';
import { runHref, useProjectMap } from '../../ui/projects.js';
import { useDismiss } from '../../ui/useDismiss.js';

export const nodeUsageKey = (q: NodeUsageQuery) =>
  ['usage', 'nodes', q.range ?? null, q.since ?? null, q.until ?? null] as const;

/** The nodes' buckets as CSV rows (VM-1012). */
export function nodesCsv(r: Pick<NodeUsageReport, 'nodes'>): CsvCell[][] {
  return [
    [
      'node',
      'bucket_start',
      'cpu_pct',
      'cpu_max_pct',
      'memory_used_mb',
      'memory_max_mb',
      'memory_total_mb',
      'reserved_mb',
      'reserved_max_mb',
      'disk_used_mb',
      'disk_total_mb',
      'runs',
      'runs_max',
    ],
    ...r.nodes.flatMap((n) =>
      n.samples.map((x) => [
        n.name,
        x.at,
        x.cpu_pct,
        x.cpu_max_pct,
        x.memory_used_mb,
        x.memory_max_mb,
        x.memory_total_mb,
        x.reserved_mb,
        x.reserved_max_mb,
        x.disk_used_mb,
        x.disk_total_mb,
        x.runs,
        x.runs_max,
      ]),
    ),
  ];
}

const W = 600;
const H = 72;
/** Runs listed under a hovered bucket at most. */
const LIST = 8;

const SERIES = {
  used: { label: 'used', color: 'var(--blue)', dash: undefined },
  reserved: { label: 'reserved by runs', color: 'var(--ac)', dash: '5 3' },
} as const;

/** MB → `350 MB` / `1.2 GB` / `24 GB`. */
export function mb(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (v < 1024) return `${Math.round(v)} MB`;
  return v >= 10 * 1024 ? `${Math.round(v / 1024)} GB` : `${(v / 1024).toFixed(1)} GB`;
}

/** Every bucket of the range, oldest first: the node's sample or null where it has none (gaps). */
export function slotsOf(
  samples: readonly NodeUsageSample[],
  since: string,
  until: string,
  stepS: number,
): { at: number; s: NodeUsageSample | null }[] {
  const step = stepS * 1000;
  const byAt = new Map(samples.map((s) => [Date.parse(s.at), s]));
  const out: { at: number; s: NodeUsageSample | null }[] = [];
  const end = Date.parse(until);
  for (let at = Math.floor(Date.parse(since) / step) * step; at <= end; at += step) {
    out.push({ at, s: byAt.get(at) ?? null });
  }
  return out;
}

/** The runs of `nodeId` active at some point in `[at, at + step)`, the longest-running first. */
export function activeRuns(
  runs: readonly NodeUsageRun[],
  nodeId: string,
  at: number,
  stepS: number,
  now = Date.now(),
): NodeUsageRun[] {
  const end = at + stepS * 1000;
  return runs
    .filter((r) => {
      if (r.node_id !== nodeId) return false;
      const start = Date.parse(r.started_at);
      const stop = r.ended_at ? Date.parse(r.ended_at) : now;
      // A run of no duration counts in the bucket it started in; one ending at the bucket's start does not.
      return start < end && (stop > at || (stop === start && start >= at));
    })
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
}

/** Line paths of `value` over the slots, 0–`max` bottom to top; a null breaks the line. */
export function linePaths(values: readonly (number | null)[], max: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  const n = values.length;
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (cur.length) out.push(cur.join(' '));
      cur = [];
      return;
    }
    const x = n <= 1 ? W / 2 : (i / (n - 1)) * W;
    const y = H - (max > 0 ? Math.min(1, Math.max(0, v / max)) : 0) * H;
    cur.push(`${cur.length ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (cur.length) out.push(cur.join(' '));
  // A lone point becomes a short dash so it stays visible.
  return out.map((d) =>
    d.includes('L') ? d : d.replace(/^M([\d.]+),([\d.]+)$/, (_, x, y) => `M${+x - 2},${y} L${+x + 2},${y}`),
  );
}

/** Time label of a bucket. */
function atLabel(ms: number, stepS: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return stepS < 3600
    ? `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
    : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

const pctOf = (used: number | null, total: number | null) =>
  used !== null && total !== null && total > 0 ? Math.min(100, (used / total) * 100) : null;

/** The latest value of each chart (the header without a hover). */
function lastOf<T>(slots: readonly { s: NodeUsageSample | null }[], f: (s: NodeUsageSample) => T | null): T | null {
  for (let i = slots.length - 1; i >= 0; i--) {
    const s = slots[i]!.s;
    const v = s ? f(s) : null;
    if (v !== null) return v;
  }
  return null;
}

function Chart({
  label,
  value,
  scale,
  aria,
  hover,
  onHover,
  slots,
  children,
}: {
  label: string;
  value: string;
  scale: string;
  aria: string;
  hover: number | null;
  /** A bucket under the pointer; `keep` = clicked. */
  onHover: (i: number, how: { keep: boolean; mouse: boolean }) => void;
  slots: number;
  children: ReactNode;
}) {
  const x = (i: number) => (slots <= 1 ? W / 2 : (i / (slots - 1)) * W);
  const pick = (e: MouseEvent<SVGSVGElement> | PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * (slots - 1));
    const mouse = 'pointerType' in e && e.pointerType === 'mouse';
    onHover(Math.max(0, Math.min(slots - 1, i)), { keep: e.type === 'click', mouse });
  };
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-baseline justify-between gap-2 text-[11px]">
        <span className="shrink-0 text-tx2">{label}</span>
        <span className="min-w-0 truncate text-right font-mono text-tx" title={value}>
          {value}
        </span>
      </div>
      {/* Above the plot: inside it the line runs through it (VM-2790). */}
      <div className="py-0.5 text-right font-mono text-[10px] leading-none text-tx3">{scale}</div>
      <div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="block h-[64px] w-full touch-none overflow-visible border-b border-bd"
          role="img"
          aria-label={aria}
          onPointerMove={pick}
          onPointerDown={pick}
          onClick={pick}
        >
          <line
            x1={0}
            x2={W}
            y1={H / 2}
            y2={H / 2}
            stroke="var(--bd)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {children}
          {hover !== null ? (
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={0}
              y2={H}
              stroke="var(--tx3)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>
    </div>
  );
}

function Line({ d, color, dash }: { d: string; color: string; dash?: string | undefined }) {
  return (
    <path
      d={d}
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeDasharray={dash}
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
    />
  );
}

function Legend() {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1" aria-label="Memory legend">
      {(['used', 'reserved'] as const).map((k) => (
        <span key={k} className="inline-flex items-center gap-1">
          <svg width="16" height="6" aria-hidden="true">
            <line
              x1="0"
              x2="16"
              y1="3"
              y2="3"
              stroke={SERIES[k].color}
              strokeWidth="2"
              strokeDasharray={SERIES[k].dash}
            />
          </svg>
          {SERIES[k].label}
        </span>
      ))}
    </span>
  );
}

/** Run and task links of the active runs: a whole 44 px line each on phones, not 20 px rows that cover each other. */
const RUN_LINK = 'hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center';

function RunList({ runs, nodeName }: { runs: readonly NodeUsageRun[]; nodeName: string }) {
  const projects = useProjectMap();
  if (runs.length === 0) return <p className="text-[12px] text-tx3">No runs on {nodeName} in this bucket.</p>;
  return (
    <ul className="flex min-w-0 flex-col gap-1 max-md:gap-0" aria-label="Active runs">
      {runs.slice(0, LIST).map((r) => {
        const p = projects.get(r.project_id);
        const href = runHref(p, r.id);
        const base = p ? `/projects/${encodeURIComponent(p.slug)}` : null;
        return (
          <li
            key={r.id}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]"
            data-testid="node-usage-run"
          >
            <ModePill mode={r.mode} />
            {href ? (
              <Link to={href} className={`font-mono text-tx2 ${RUN_LINK}`}>
                {r.id.slice(-6).toLowerCase()}
              </Link>
            ) : (
              <span className="font-mono text-tx2">{r.id.slice(-6).toLowerCase()}</span>
            )}
            {r.task_key && base ? (
              <EntityLink
                to={p && !p.internal ? { kind: 'task', project: p.slug, key: r.task_key } : null}
                className={`font-mono ${RUN_LINK}`}
              >
                {r.task_key}
                {r.task_count > 1 ? ` +${r.task_count - 1}` : ''}
              </EntityLink>
            ) : null}
            <EntityLink
              to={p ? { kind: 'project', slug: p.slug, internal: p.internal } : null}
              className={`min-w-0 truncate text-tx3 ${RUN_LINK}`}
            >
              {p?.name ?? 'deleted project'}
            </EntityLink>
            <span className="ml-auto font-mono text-tx3">{r.memory_mb !== null ? mb(r.memory_mb) : 'no request'}</span>
          </li>
        );
      })}
      {runs.length > LIST ? <li className="text-[11px] text-tx3">{`and ${runs.length - LIST} more`}</li> : null}
    </ul>
  );
}

/**
 * The runs of a hovered bucket, floating under the node's card (VM-1741; the card is `relative`). In the flow it grew
 * the card on every hover and the cards below jumped. The gap above it is part of it, so the mouse gets from the card to
 * the links without leaving both (VM-2669); touch keeps it until Hide.
 */
export function RunsPanel({ title, onHide, children }: { title: string; onHide: () => void; children: ReactNode }) {
  return (
    <div className="absolute inset-x-0 top-full z-20 min-w-0 pt-1" data-testid="node-usage-runs">
      <div className="min-w-0 rounded-md border border-bd bg-s1 p-3 shadow-xl">
        <div className="mb-1 flex min-w-0 items-baseline gap-2 text-[11px] text-tx3">
          <span className="min-w-0 flex-1">{title}</span>
          <button type="button" className="shrink-0 text-blue hover:underline max-md:min-h-11" onClick={onHide}>
            Hide
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function NodeBlock({ n, report, alone }: { n: NodeUsage; report: NodeUsageReport; alone: boolean }) {
  // The bucket by its time: the window moves on while a kept one is read.
  const [picked, setPicked] = useState<{ at: number; kept: boolean } | null>(null);
  const card = useRef<HTMLElement>(null);
  useDismiss(picked?.kept === true, () => setPicked(null), card);
  const stepS = report.step_s;
  const slots = slotsOf(n.samples, report.since, report.until, stepS);
  const count = slots.length;
  const found = picked ? slots.findIndex((x) => x.at === picked.at) : -1;
  const hover = found >= 0 ? found : null;
  const cur = hover !== null ? slots[hover] : undefined;
  const onHover = (i: number, { keep, mouse }: { keep: boolean; mouse: boolean }) => {
    const at = slots[i]!.at;
    // A kept bucket stays while the mouse crosses the other charts on its way to the list.
    setPicked((p) => (keep ? { at, kept: true } : p?.kept && mouse ? p : { at, kept: p?.kept ?? false }));
  };
  const s = cur ? cur.s : null;
  const vals = (f: (s: NodeUsageSample) => number | null) => slots.map((x) => (x.s ? f(x.s) : null));
  const memTotal = Math.max(
    0,
    ...n.samples.map((x) => Math.max(x.memory_total_mb ?? 0, x.reserved_max_mb, x.memory_max_mb ?? 0)),
  );
  const runsTop = Math.max(1, ...n.samples.map((x) => x.runs_max));
  const empty = n.samples.length === 0;
  const latestCpu = lastOf(slots, (x) => x.cpu_pct);
  const latestMem = lastOf(slots, (x) => x.memory_used_mb);
  const latestRes = slots.at(-1)?.s?.reserved_mb ?? 0;
  const latestDisk = lastOf(slots, (x) => (x.disk_used_mb !== null ? x : null));
  const peakRuns = Math.max(0, ...n.samples.map((x) => x.runs_max));
  const show = hover !== null;
  const cpuText = show
    ? s?.cpu_pct != null
      ? `${Math.round(s.cpu_pct)}%${s.cpu_max_pct != null ? ` · peak ${Math.round(s.cpu_max_pct)}%` : ''}`
      : '—'
    : latestCpu !== null
      ? `${Math.round(latestCpu)}% now`
      : '—';
  const memText = show
    ? s
      ? `${mb(s.memory_used_mb)} used · ${mb(s.reserved_mb)} reserved`
      : '—'
    : `${mb(latestMem)} used · ${mb(latestRes)} reserved`;
  const diskSample = show ? s : latestDisk;
  const diskText =
    diskSample && diskSample.disk_used_mb !== null
      ? `${Math.round(pctOf(diskSample.disk_used_mb, diskSample.disk_total_mb) ?? 0)}% · ${mb(diskSample.disk_used_mb)} of ${mb(diskSample.disk_total_mb)}`
      : '—';
  const runsText = show ? (s ? `${s.runs_max} at once · ${s.runs} active` : '0') : `peak ${peakRuns} at once`;
  const active = cur ? activeRuns(report.runs, n.id, cur.at, stepS, Date.parse(report.until)) : [];
  const bar = count <= 1 ? W : W / count;
  const x = (i: number) => (count <= 1 ? W / 2 : (i / (count - 1)) * W);
  return (
    <section
      ref={card}
      aria-label={`Node ${n.name}`}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setPicked((p) => (p?.kept ? p : null));
      }}
      data-testid="usage-node"
      className="relative flex min-w-0 flex-col gap-2.5 rounded-md border border-bd bg-s1 p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <EntityLink
          to={{ kind: 'node', id: n.id }}
          className="min-w-0 truncate text-[13px] font-semibold"
          title={n.name}
        >
          {n.name}
        </EntityLink>
        {n.status !== 'ready' ? <Pill tone={n.status === 'unreachable' ? 'red' : 'yellow'}>{n.status}</Pill> : null}
        <span className="ml-auto text-[11px] text-tx3" aria-live="polite">
          {cur ? atLabel(cur.at, stepS) : empty ? '' : 'hover a chart for its runs, click to keep them'}
        </span>
      </div>
      {empty ? (
        <p className="text-[12px] text-tx3">No heartbeats or runs in this range.</p>
      ) : (
        <>
          <div
            className={`grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 max-sm:grid-cols-1 ${alone ? 'min-[1600px]:grid-cols-4' : ''}`}
          >
            <Chart
              label="CPU"
              value={cpuText}
              scale="100%"
              aria={`${n.name}: CPU use over the range, ${cpuText}`}
              hover={hover}
              onHover={onHover}
              slots={count}
            >
              {linePaths(
                vals((v) => v.cpu_pct),
                100,
              ).map((d, j) => (
                <Line key={j} d={d} color="var(--blue)" />
              ))}
            </Chart>
            <Chart
              label="Memory"
              value={memText}
              scale={mb(memTotal)}
              aria={`${n.name}: memory used and reserved by runs over the range, ${memText}`}
              hover={hover}
              onHover={onHover}
              slots={count}
            >
              {linePaths(
                slots.map((x) => (x.s ? x.s.reserved_mb : 0)),
                memTotal,
              ).map((d, j) => (
                <Line key={`r${j}`} d={d} color={SERIES.reserved.color} dash={SERIES.reserved.dash} />
              ))}
              {linePaths(
                vals((v) => v.memory_used_mb),
                memTotal,
              ).map((d, j) => (
                <Line key={`u${j}`} d={d} color={SERIES.used.color} />
              ))}
            </Chart>
            <Chart
              label="Disk"
              value={diskText}
              scale="100%"
              aria={`${n.name}: disk use over the range, ${diskText}`}
              hover={hover}
              onHover={onHover}
              slots={count}
            >
              {linePaths(
                vals((v) => pctOf(v.disk_used_mb, v.disk_total_mb)),
                100,
              ).map((d, j) => (
                <Line key={j} d={d} color="var(--blue)" />
              ))}
            </Chart>
            <Chart
              label="Runs"
              value={runsText}
              scale={String(runsTop)}
              aria={`${n.name}: runs running at once over the range, ${runsText}`}
              hover={hover}
              onHover={onHover}
              slots={count}
            >
              {slots.map((sl, i) =>
                sl.s && sl.s.runs_max > 0 ? (
                  <rect
                    key={sl.at}
                    data-runs={sl.s.runs_max}
                    x={Math.max(0, x(i) - (bar * 0.8) / 2)}
                    width={bar * 0.8}
                    y={H - (sl.s.runs_max / runsTop) * H}
                    height={(sl.s.runs_max / runsTop) * H}
                    fill="color-mix(in srgb, var(--blue) 55%, transparent)"
                  />
                ) : null,
              )}
            </Chart>
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-tx3">
            <span className="font-mono">{atLabel(slots[0]!.at, stepS)}</span>
            <Legend />
            <span className="font-mono">{atLabel(slots.at(-1)!.at, stepS)}</span>
          </div>
          {cur ? (
            <RunsPanel
              title={`Runs active ${atLabel(cur.at, stepS)}${report.runs_truncated ? ' (only the newest runs of the range are listed)' : ''}`}
              onHide={() => setPicked(null)}
            >
              <RunList runs={active} nodeName={n.name} />
            </RunsPanel>
          ) : null}
        </>
      )}
    </section>
  );
}

export function NodesSection({ query, slug = '' }: { query: NodeUsageQuery; slug?: string }) {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: nodeUsageKey(query),
    queryFn: () => api.ops.getNodeUsage({ query }) as Promise<NodeUsageReport>,
    refetchInterval: query.until ? false : 60_000,
    // Custom days up to today end now: the end moves with the clock, the days (`slug`) stay.
    ...movingWindow<NodeUsageReport>(client, query.until && slug ? { id: slug } : {}, 'nodes'),
  });
  return (
    <Card>
      <CardHeader
        title="Nodes"
        right={
          <>
            <span className="text-tx3 max-md:hidden">
              CPU, memory used vs reserved by runs, disk and runs over the range
            </span>
            <CsvButton
              what="the node history"
              name={csvName('usage', 'nodes', slug)}
              rows={q.data ? () => nodesCsv(q.data) : null}
            />
          </>
        }
        wrap
      />
      {q.error && !q.data ? (
        <QueryLoadError what="the node history" q={q} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : q.data.nodes.length === 0 ? (
        <Note>No nodes yet.</Note>
      ) : (
        <div
          className={`grid min-w-0 gap-3 p-4 max-md:p-3 ${q.data.nodes.length > 1 ? 'min-[1100px]:grid-cols-2' : ''}`}
        >
          {q.data.nodes.map((n) => (
            <NodeBlock key={n.id} n={n} report={q.data} alone={q.data.nodes.length === 1} />
          ))}
        </div>
      )}
    </Card>
  );
}
