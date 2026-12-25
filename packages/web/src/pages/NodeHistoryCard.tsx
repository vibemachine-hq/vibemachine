/**
 * The node page's resource history (task VM-310, SPEC §15 Metrics): CPU, memory and disk use over 1 h / 24 h / 7 d /
 * 30 d from `GET /nodes/:id/history` — three small line charts on one 0–100 % scale (memory and disk as a share of
 * their totals), a crosshair with the bucket's values on hover or touch, gaps where the node sent no heartbeat.
 * Task VM-687: two more charts on the same scale for the node agent's own memory (the master's process and container
 * too for the in-process node) — the V8 heap of its limit (with RSS) and the cgroup working set of the container limit
 * (with the file cache the kernel may drop); shown once a bucket carries them (absent from older nodes).
 * Task VM-726: the heap chart has a second line, the live heap after the last major GC (garbage excluded): a leak
 * shows as that line rising, while the heap in use swings with every GC.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, NodeHistory, NodeHistorySample } from '@vibem/shared';
import type { NodeHistoryResolution } from '@vibem/shared/light';
import { useState, type PointerEvent } from 'react';
import { api } from '../lib/api.js';
import { Card, CardHeader, Note, QueryLoadError } from '../ui/kit.js';
import { useCatalogText } from '../ui/simple.js';
import { Segmented } from './controls.js';
import { nodeQueryEnabled } from './node-removal.js';
import { clock, shortDay } from '../ui/format.js';

export const HISTORY_RANGES = ['1h', '24h', '7d', '30d'] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];
const RANGE_MS: Record<HistoryRange, number> = {
  '1h': 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
};
const RANGE_BY: Record<HistoryRange, NodeHistoryResolution> = { '1h': '1m', '24h': '1m', '7d': '15m', '30d': '15m' };

export const nodeHistoryKey = (id: string, range: HistoryRange) => ['nodes', 'history', id, range] as const;

/** The query of a range: start rounded down to the minute (stable keys) and the bucket size. */
export function historyQuery(range: HistoryRange, now = Date.now()): { since: string; by: NodeHistoryResolution } {
  const minute = Math.floor(now / 60_000) * 60_000;
  return { since: new Date(minute - RANGE_MS[range]).toISOString(), by: RANGE_BY[range] };
}

/** MB → `350 MB` / `1.2 GB` / `24 GB` (as the node page's meters). */
function mb(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v < 1024) return `${Math.round(v)} MB`;
  return v >= 10 * 1024 ? `${Math.round(v / 1024)} GB` : `${(v / 1024).toFixed(1)} GB`;
}

export type HistoryMetric = 'cpu' | 'memory' | 'disk' | 'heap' | 'heapLive' | 'agent';

/**
 * A bucket's value of `metric` in % (memory and disk: used of total; heap: V8 heap used of its limit; agent: cgroup
 * working set of the container limit), null when unknown or unlimited.
 */
export function metricPct(s: NodeHistorySample, metric: HistoryMetric): number | null {
  const share = (used: number | null | undefined, total: number | null | undefined) =>
    used != null && total != null && total > 0 ? Math.min(100, (used / total) * 100) : null;
  if (metric === 'cpu') return s.cpu_pct === null ? null : Math.max(0, Math.min(100, s.cpu_pct));
  if (metric === 'memory') return share(s.memory_used_mb, s.memory_total_mb);
  if (metric === 'heap') return share(s.agent_heap_used_mb, s.agent_heap_limit_mb);
  if (metric === 'heapLive') return share(s.agent_heap_live_mb, s.agent_heap_limit_mb);
  if (metric === 'agent') return share(s.agent_used_mb, s.agent_limit_mb);
  return share(s.disk_used_mb, s.disk_total_mb);
}

/** Whether a bucket carries the agent's memory for `metric` (the section is shown once any bucket does). */
export function hasAgentValue(s: NodeHistorySample, metric: 'heap' | 'agent'): boolean {
  return metric === 'heap' ? s.agent_heap_used_mb != null : s.agent_used_mb != null;
}

/** The value text of a bucket for the hover line. */
export function metricText(s: NodeHistorySample, metric: HistoryMetric): string {
  const pct = metricPct(s, metric);
  if (pct === null) return '–';
  const p = `${Math.round(pct)}%`;
  if (metric === 'cpu') return s.cpu_max_pct !== null ? `${p} · peak ${Math.round(s.cpu_max_pct)}%` : p;
  if (metric === 'memory') return `${p} · ${mb(s.memory_used_mb)} of ${mb(s.memory_total_mb)}`;
  return `${p} · ${mb(s.disk_used_mb)} of ${mb(s.disk_total_mb)}`;
}

/** The value text of the agent's memory: MB first (also without a limit), the share when there is one. */
export function agentText(s: NodeHistorySample, metric: 'heap' | 'agent'): string {
  if (!hasAgentValue(s, metric)) return '–';
  const pct = metricPct(s, metric);
  const share = pct === null ? '' : `${Math.round(pct)}% · `;
  if (metric === 'heap') {
    const rss = s.agent_rss_mb != null ? ` · RSS ${mb(s.agent_rss_mb)}` : '';
    const of = s.agent_heap_limit_mb != null ? ` of ${mb(s.agent_heap_limit_mb)}` : '';
    const live = s.agent_heap_live_mb != null ? ` · ${mb(s.agent_heap_live_mb)} live` : '';
    return `${share}${mb(s.agent_heap_used_mb ?? null)}${of}${live}${rss}`;
  }
  const cache = s.agent_file_mb != null ? ` + ${mb(s.agent_file_mb)} cache` : '';
  const of = s.agent_limit_mb != null ? ` of ${mb(s.agent_limit_mb)}` : ' · no limit';
  return `${share}${mb(s.agent_used_mb ?? null)}${cache}${of}`;
}

/**
 * SVG polyline paths (one per run of consecutive buckets; a missing bucket breaks the line) in a `width` × `height`
 * box from `from` to `to` (ms), 0–100 % bottom to top. A lone bucket becomes a short dash so it stays visible.
 */
export function historyPaths(
  samples: readonly NodeHistorySample[],
  metric: HistoryMetric,
  from: number,
  to: number,
  stepMs: number,
  width: number,
  height: number,
): string[] {
  const span = Math.max(1, to - from);
  const x = (ms: number) => ((ms - from) / span) * width;
  const y = (pct: number) => height - (pct / 100) * height;
  const runs: [number, number][][] = [];
  let prev: number | null = null;
  for (const s of samples) {
    const at = Date.parse(s.at);
    const pct = metricPct(s, metric);
    if (pct === null || !Number.isFinite(at)) {
      prev = null;
      continue;
    }
    // The point sits in the middle of its bucket.
    const pt: [number, number] = [x(at + stepMs / 2), y(pct)];
    if (prev !== null && at - prev <= stepMs * 1.5) runs.at(-1)!.push(pt);
    else runs.push([pt]);
    prev = at;
  }
  const r = (n: number) => Math.round(n * 10) / 10;
  return runs.map((run) => {
    const pts =
      run.length === 1 ? [[run[0]![0] - 1.5, run[0]![1]] as const, [run[0]![0] + 1.5, run[0]![1]] as const] : run;
    return pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${r(px)} ${r(py)}`).join(' ');
  });
}

/** The bucket nearest to `ms` (within one bucket), or null. */
export function nearestSample(
  samples: readonly NodeHistorySample[],
  ms: number,
  stepMs: number,
): NodeHistorySample | null {
  let best: NodeHistorySample | null = null;
  let dist = Infinity;
  for (const s of samples) {
    const d = Math.abs(Date.parse(s.at) + stepMs / 2 - ms);
    if (d < dist) {
      dist = d;
      best = s;
    }
  }
  return dist <= stepMs ? best : null;
}

/**
 * Time of a bucket: hours and minutes today; on the short ranges a time of another day says which (VM-705: the 24 h
 * range started "12:00" yesterday and read like a few minutes) — `yesterday 12:00`, else day and time.
 */
export function historyTime(at: string, range: HistoryRange, now: number = Date.now()): string {
  const d = new Date(at);
  const hm = clock(at);
  const day = (t: Date) => `${t.getFullYear()}-${t.getMonth()}-${t.getDate()}`;
  if (range === '1h' || range === '24h') {
    const today = new Date(now);
    if (day(d) === day(today)) return hm;
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (day(d) === day(yesterday)) return `yesterday ${hm}`;
  }
  return `${shortDay(at, now)} ${hm}`;
}

const W = 600;
const H = 96;
const METRICS: { key: HistoryMetric; label: string }[] = [
  { key: 'cpu', label: 'CPU' },
  { key: 'memory', label: 'Memory' },
  { key: 'disk', label: 'Disk' },
];

/**
 * The agent's memory sections, shown when a bucket of the range carries them; worded for the master's process and
 * container when the last bucket says the agent runs inside the master.
 */
export function agentMetrics(samples: readonly NodeHistorySample[]): { key: 'heap' | 'agent'; label: string }[] {
  const last = [...samples].reverse().find((s) => s.agent_rss_mb != null);
  if (!last) return [];
  const who = last.agent_with_master ? 'Master + agent' : 'Agent';
  const out: { key: 'heap' | 'agent'; label: string }[] = [];
  if (samples.some((s) => hasAgentValue(s, 'heap'))) out.push({ key: 'heap', label: `${who} heap` });
  if (samples.some((s) => hasAgentValue(s, 'agent'))) out.push({ key: 'agent', label: `${who} memory` });
  return out;
}

export function NodeHistoryCard({ node: n }: { node: Node }) {
  const words = useCatalogText();
  const [range, setRange] = useState<HistoryRange>('24h');
  const q = useQuery({
    queryKey: nodeHistoryKey(n.id, range),
    queryFn: () => {
      const query = historyQuery(range);
      return api.ops.getNodeHistory({ params: { id: n.id }, query: query as never }) as Promise<NodeHistory>;
    },
    refetchInterval: range === '1h' || range === '24h' ? 60_000 : 300_000,
    enabled: nodeQueryEnabled(n.id),
  });
  const h = q.data;
  return (
    <Card>
      <CardHeader wrap title="History" right={<HistoryRangeSwitch range={range} onChange={setRange} />} />
      {q.error ? (
        <QueryLoadError what={words('the node history')} q={q} />
      ) : !h ? (
        <Note>Loading…</Note>
      ) : h.samples.length === 0 ? (
        <Note>{words('No heartbeats in this range yet: the history fills in while the node is connected.')}</Note>
      ) : (
        <HistoryCharts
          key={range}
          history={h}
          range={range}
          metrics={[...METRICS, ...agentMetrics(h.samples)]}
          twoColumns
        />
      )}
    </Card>
  );
}

/**
 * The range switch of a history card's header; `label` names it apart from other range switches on the same page
 * (Settings › Diagnostics has the master's memory and the database statistics, VM-1142).
 */
export function HistoryRangeSwitch({
  range,
  onChange,
  label = 'History range',
}: {
  range: HistoryRange;
  onChange: (r: HistoryRange) => void;
  label?: string;
}) {
  return <Segmented label={label} value={range} options={HISTORY_RANGES} onChange={onChange} />;
}

/**
 * The charts of a history (shared by the node page and the master's memory history, VM-723): one line chart per
 * metric on a 0–100 % scale, the bucket's values on hover or touch.
 */
export function HistoryCharts({
  history: h,
  range,
  metrics,
  twoColumns = false,
}: {
  history: { since: string; step_s: number; by: NodeHistoryResolution; samples: NodeHistorySample[] };
  range: HistoryRange;
  metrics: { key: HistoryMetric; label: string }[];
  /** Two charts side by side from 1024 px on (the full-width node page, VM-2799). */
  twoColumns?: boolean;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const step = h.step_s * 1000;
  const from = Date.parse(h.since);
  const to = Math.max(Date.now(), from + step);
  const shown = hover !== null ? nearestSample(h.samples, hover, step) : null;
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    setHover(from + ((e.clientX - box.left) / box.width) * (to - from));
  };
  const crossX = shown ? ((Date.parse(shown.at) + step / 2 - from) / (to - from)) * 100 : null;
  return (
    <div className="flex flex-col gap-3 px-4 py-3" onPointerLeave={() => setHover(null)}>
      <div className="flex h-5 items-baseline justify-between gap-3 font-mono text-[12px] text-tx2" aria-live="polite">
        <span className="truncate" data-testid="history-at">
          {shown ? historyTime(shown.at, range) : `Averages per ${h.by === '1m' ? 'minute' : '15 minutes'}`}
        </span>
        <span className="shrink-0 text-tx3">{historyTime(h.since, range)} – now</span>
      </div>
      <div className={`grid min-w-0 gap-3 ${twoColumns ? 'lg:grid-cols-2 lg:items-end lg:gap-x-6' : ''}`}>
        {metrics.map((m) => {
          const agent = m.key === 'heap' || m.key === 'agent' ? m.key : null;
          const text = (s: NodeHistorySample) => (agent ? agentText(s, agent) : metricText(s, m.key));
          const latest = [...h.samples]
            .reverse()
            .find((s) => (agent ? hasAgentValue(s, agent) : metricPct(s, m.key) !== null));
          const paths = historyPaths(h.samples, m.key, from, to, step, W, H);
          // The heap chart's second line (VM-726): the live heap after the last major GC.
          const livePaths = m.key === 'heap' ? historyPaths(h.samples, 'heapLive', from, to, step, W, H) : [];
          const value = shown ?? latest;
          return (
            <section key={m.key} aria-label={`${m.label} history`} className="flex min-w-0 flex-col gap-1">
              {/* The value moves under the label when both do not fit (the agent's lines on a phone). */}
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-[12px]">
                <span className="flex shrink-0 items-baseline gap-2">
                  <span className="font-medium text-tx">{m.label}</span>
                  {livePaths.length > 0 && (
                    // Which line is which (VM-726): solid = in use, dashed = live after the last major GC.
                    <span className="text-[11px] text-tx3" data-testid="history-heap-legend">
                      <span aria-hidden="true" style={{ color: 'var(--blue)' }}>
                        ━
                      </span>{' '}
                      in use{' '}
                      <span aria-hidden="true" style={{ color: 'var(--teal)' }}>
                        ┅
                      </span>{' '}
                      live
                    </span>
                  )}
                </span>
                {/* The agent's values wrap rather than lose their end on a phone (VM-726: `… MB live · RSS …`). */}
                <span
                  className={`min-w-0 font-mono text-tx2 ${agent ? 'break-words' : 'truncate'}`}
                  data-testid={`history-${m.key}`}
                >
                  {value ? text(value) : '–'}
                </span>
              </div>
              {/* The scale's top, above the plot: inside it a high line runs through it (VM-2790). */}
              <span className="text-right font-mono text-[10px] leading-none text-tx3">100%</span>
              <div
                className="relative h-[72px] touch-none border-b border-bd"
                role="img"
                aria-label={`${m.label} use, ${range}: ${latest ? `latest ${text(latest)}` : 'no data'}`}
                onPointerMove={onMove}
                onPointerDown={onMove}
              >
                {/* Recessive grid: 50 % and 100 %. */}
                <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-bd opacity-60" />
                <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-bd opacity-60" />
                <svg
                  viewBox={`0 0 ${W} ${H}`}
                  preserveAspectRatio="none"
                  className="absolute inset-0 h-full w-full overflow-visible"
                  aria-hidden="true"
                >
                  {paths.map((d, i) => (
                    <path
                      key={i}
                      d={d}
                      fill="none"
                      stroke="var(--blue)"
                      strokeWidth={2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                  {livePaths.map((d, i) => (
                    <path
                      key={`live-${i}`}
                      d={d}
                      data-testid="history-heap-live"
                      fill="none"
                      stroke="var(--teal)"
                      strokeWidth={2}
                      strokeDasharray="4 3"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </svg>
                {crossX !== null && (
                  <div
                    className="pointer-events-none absolute inset-y-0 w-px bg-tx3"
                    style={{ left: `${crossX}%` }}
                    aria-hidden="true"
                  />
                )}
                {crossX !== null && shown && metricPct(shown, m.key) !== null && (
                  <span
                    className="pointer-events-none absolute size-2 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-s1"
                    style={{
                      left: `${crossX}%`,
                      bottom: `${metricPct(shown, m.key)}%`,
                      background: 'var(--blue)',
                    }}
                    aria-hidden="true"
                  />
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
