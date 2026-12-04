/**
 * The node page's resource history (task VM-310, SPEC §15 Metrics): CPU, memory and disk use over 1 h / 24 h / 7 d /
 * 30 d from `GET /nodes/:id/history` — three small line charts on one 0–100 % scale (memory and disk as a share of
 * their totals), a crosshair with the bucket's values on hover or touch, gaps where the node sent no heartbeat.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, NodeHistory, NodeHistorySample } from '@vibem/shared';
import { NODE_HISTORY_STEP_MS, type NodeHistoryResolution } from '@vibem/shared/light';
import { useState, type PointerEvent } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Card, CardHeader, Note } from '../ui/kit.js';
import { Segmented } from './controls.js';
import { nodeQueryEnabled } from './node-removal.js';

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

export type HistoryMetric = 'cpu' | 'memory' | 'disk';

/** A bucket's value of `metric` in % (memory and disk: used of total), null when unknown. */
export function metricPct(s: NodeHistorySample, metric: HistoryMetric): number | null {
  const share = (used: number | null, total: number | null) =>
    used !== null && total !== null && total > 0 ? Math.min(100, (used / total) * 100) : null;
  if (metric === 'cpu') return s.cpu_pct === null ? null : Math.max(0, Math.min(100, s.cpu_pct));
  if (metric === 'memory') return share(s.memory_used_mb, s.memory_total_mb);
  return share(s.disk_used_mb, s.disk_total_mb);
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
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = (t: Date) => `${t.getFullYear()}-${t.getMonth()}-${t.getDate()}`;
  if (range === '1h' || range === '24h') {
    const today = new Date(now);
    if (day(d) === day(today)) return hm;
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (day(d) === day(yesterday)) return `yesterday ${hm}`;
  }
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
}

const W = 600;
const H = 96;
const METRICS: { key: HistoryMetric; label: string }[] = [
  { key: 'cpu', label: 'CPU' },
  { key: 'memory', label: 'Memory' },
  { key: 'disk', label: 'Disk' },
];

export function NodeHistoryCard({ node: n }: { node: Node }) {
  const [range, setRange] = useState<HistoryRange>('24h');
  const [hover, setHover] = useState<number | null>(null);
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
  const step = h ? h.step_s * 1000 : NODE_HISTORY_STEP_MS[RANGE_BY[range]];
  const from = h ? Date.parse(h.since) : 0;
  const to = h ? Math.max(Date.now(), from + step) : 1;
  const shown = h && hover !== null ? nearestSample(h.samples, hover, step) : null;
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    setHover(from + ((e.clientX - box.left) / box.width) * (to - from));
  };
  const crossX = shown ? ((Date.parse(shown.at) + step / 2 - from) / (to - from)) * 100 : null;
  return (
    <Card>
      <CardHeader
        title="History"
        right={
          <Segmented
            label="History range"
            value={range}
            options={HISTORY_RANGES}
            onChange={(r) => {
              setRange(r);
              setHover(null);
            }}
          />
        }
      />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !h ? (
        <Note>Loading…</Note>
      ) : h.samples.length === 0 ? (
        <Note>No heartbeats in this range yet: the history fills in while the node is connected.</Note>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3" onPointerLeave={() => setHover(null)}>
          <div
            className="flex h-5 items-baseline justify-between gap-3 font-mono text-[12px] text-tx2"
            aria-live="polite"
          >
            <span className="truncate" data-testid="history-at">
              {shown ? historyTime(shown.at, range) : `Averages per ${h.by === '1m' ? 'minute' : '15 minutes'}`}
            </span>
            <span className="shrink-0 text-tx3">{historyTime(h.since, range)} – now</span>
          </div>
          {METRICS.map((m) => {
            const latest = [...h.samples].reverse().find((s) => metricPct(s, m.key) !== null);
            const paths = historyPaths(h.samples, m.key, from, to, step, W, H);
            const value = shown ?? latest;
            return (
              <section key={m.key} aria-label={`${m.label} history`} className="flex min-w-0 flex-col gap-1">
                <div className="flex items-baseline justify-between gap-3 text-[12px]">
                  <span className="font-medium text-tx">{m.label}</span>
                  <span className="min-w-0 truncate font-mono text-tx2" data-testid={`history-${m.key}`}>
                    {value ? metricText(value, m.key) : '–'}
                  </span>
                </div>
                <div
                  className="relative h-[72px] touch-none border-b border-bd"
                  role="img"
                  aria-label={`${m.label} use, ${range}: ${latest ? `latest ${metricText(latest, m.key)}` : 'no data'}`}
                  onPointerMove={onMove}
                  onPointerDown={onMove}
                >
                  {/* Recessive grid: 50 % and 100 %. */}
                  <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-bd opacity-60" />
                  <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-bd opacity-60" />
                  <span className="pointer-events-none absolute top-0 right-0 font-mono text-[10px] leading-none text-tx3">
                    100%
                  </span>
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
      )}
    </Card>
  );
}
