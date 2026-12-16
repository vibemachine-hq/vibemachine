// Tables and charts in chats (task VM-1003): a controller or chat session shows rows or a known dataset (account usage,
// account limit windows, node history, run stats) inline. A table sorts by any column; a chart (line, bar, stacked)
// shows the values of the x under the pointer or finger and can switch to the table. Datasets are read through
// `GET /chat-requests/:id/data` (refreshed every minute); inline rows are shown as sent. Nobody answers either.
import {
  chatData,
  durationText,
  type ChatData,
  type ChatDataValue,
  type ChatRequest,
  type ChatRequestChartSpec,
  type ChatRequestTableSpec,
  type DataFormat,
} from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChartColumn, ChartLine, Table2 } from 'lucide-react';
import { useMemo, useState, type PointerEvent } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Segmented } from '../pages/controls.js';
import { accountColor } from '../ui/accountColors.js';
import { tokens, usd } from '../ui/format.js';
import { ScrollX } from '../ui/ScrollX.js';
import { RequestShell } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

/** Under `runs` so the chat's own refreshes reach it too. */
export const dataKey = (request: Pick<ChatRequest, 'id' | 'run_id'>) =>
  ['runs', request.run_id, 'chat-requests', request.id, 'data'] as const;

const REFRESH_MS = 60_000;
/** Rows a table shows before "Show all". */
const TABLE_ROWS = 50;
/** Series colours of a chart, in order (theme tokens: right in light and dark); accounts bring their own. */
const SERIES_COLORS = ['var(--blue)', 'var(--teal)', 'var(--ac)', 'var(--yellow)', 'var(--green)', 'var(--red)'];

type Column = ChatData['columns'][number];

/** A value as its column's format shows it; `–` for none. */
export function formatValue(v: ChatDataValue | undefined, format: DataFormat): string {
  if (v === null || v === undefined || v === '') return '–';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  // A date-only text value (`2026-12-07`, an x of days) reads like every other date: `7 Dec` (VM-1261).
  if (typeof v === 'string') return format === 'time' || DATE_ONLY.test(v) ? timeLabel(v) : v;
  switch (format) {
    case 'percent':
      return `${Number(v.toFixed(1))}%`;
    case 'usd':
      return usd(v);
    case 'tokens':
      return tokens(v);
    case 'mb':
      return v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`;
    case 'duration_ms':
      return durationText(Math.round(v / 1000));
    case 'time':
      return timeLabel(new Date(v).toISOString());
    default:
      return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `7 Dec` for a midnight (or a date without a time), else `7 Dec 14:05` (today: `14:05`; `withDay` keeps the date also
 * today: the labels of one axis share a format, VM-1261).
 */
export function timeLabel(iso: string, now = Date.now(), withDay = false): string {
  // A plain date is that day in the viewer's zone, not UTC midnight.
  const d = DATE_ONLY.test(iso) ? new Date(`${iso}T00:00`) : new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
  const midnight = d.getHours() === 0 && d.getMinutes() === 0;
  if (midnight) return day;
  return !withDay && new Date(now).toDateString() === d.toDateString() ? hm : `${day} ${hm}`;
}

/** Rows sorted by a column: numbers by value, text by locale; empty values last either way. */
export function sortRows(
  rows: readonly Record<string, ChatDataValue>[],
  key: string,
  dir: 'asc' | 'desc',
): Record<string, ChatDataValue>[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    const xe = x === null || x === undefined || x === '';
    const ye = y === null || y === undefined || y === '';
    if (xe || ye) return xe === ye ? 0 : xe ? 1 : -1;
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * sign;
    return String(x).localeCompare(String(y), undefined, { numeric: true }) * sign;
  });
}

/** The colour of a series: its account's, else the next theme colour. */
export function seriesColor(c: Column | undefined, i: number): string {
  if (c?.account_color !== undefined) return accountColor(c.account_color);
  return SERIES_COLORS[i % SERIES_COLORS.length]!;
}

const num = (v: ChatDataValue | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function DataRequestCard({ request }: { request: ChatRequest }) {
  const kind = request.kind === 'chart' ? 'chart' : 'table';
  const spec = request.spec as ChatRequestTableSpec | ChatRequestChartSpec;
  const inline = useMemo(() => (spec.rows ? chatData(kind, spec) : null), [kind, spec]);
  const q = useQuery({
    queryKey: dataKey(request),
    queryFn: async () => (await api.ops.getChatRequestData({ params: { id: request.id } })) as ChatData,
    enabled: inline === null,
    refetchInterval: REFRESH_MS,
  });
  const data = inline ?? q.data;
  const [view, setView] = useState<'chart' | 'table'>(kind);
  const Icon = kind === 'table' ? Table2 : data?.type === 'line' ? ChartLine : ChartColumn;
  return (
    <RequestShell
      request={request}
      title={spec.title}
      state={request.state}
      lead="Shown by"
      icon={<Icon size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      {(data?.note || kind === 'chart') && (
        // The Chart/Table toggle keeps one place, at the right (VM-1261): beside the note, or under it when it wraps.
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="min-w-0 flex-[1_1_16rem] text-[12px] text-tx3 [overflow-wrap:anywhere]" data-testid="data-note">
            {data?.note ?? ''}
          </p>
          {kind === 'chart' ? (
            <div className="ml-auto shrink-0" data-testid="data-view-toggle">
              <Segmented
                label="Show as"
                value={view}
                options={['chart', 'table'] as const}
                labels={{ chart: 'Chart', table: 'Table' }}
                onChange={setView}
              />
            </div>
          ) : null}
        </div>
      )}
      {q.error && !inline ? (
        <p role="alert" className="mt-2 text-[12px] text-red [overflow-wrap:anywhere]">
          {errorMessage(q.error)}
        </p>
      ) : !data ? (
        <p className="mt-2 text-[12px] text-tx3">Loading…</p>
      ) : data.rows.length === 0 ? (
        <p className="mt-2 text-[12px] text-tx3">No rows.</p>
      ) : view === 'chart' && kind === 'chart' ? (
        <DataChart data={data} title={spec.title} />
      ) : (
        <DataTable data={data} initial={(spec as ChatRequestTableSpec).sort} title={spec.title} />
      )}
    </RequestShell>
  );
}

export function DataTable({
  data,
  initial,
  title,
}: {
  data: ChatData;
  initial?: { key: string; dir: 'asc' | 'desc' } | undefined;
  title: string;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(
    initial && data.columns.some((c) => c.key === initial.key) ? initial : null,
  );
  const [all, setAll] = useState(false);
  const rows = sort ? sortRows(data.rows, sort.key, sort.dir) : data.rows;
  const shown = all ? rows : rows.slice(0, TABLE_ROWS);
  const numeric = (c: Column) => c.format !== 'text' && c.format !== 'time';
  return (
    <div className="mt-2 min-w-0">
      <ScrollX hint="More columns to the right">
        <table className="w-full border-collapse text-[12.5px]" aria-label={title}>
          <thead>
            <tr className="border-b border-bd">
              {data.columns.map((c) => {
                const active = sort?.key === c.key;
                const SortIcon = sort?.dir === 'asc' ? ArrowUp : ArrowDown;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className={`px-0 py-0 font-medium whitespace-nowrap text-tx3 ${numeric(c) ? 'text-right' : 'text-start'}`}
                  >
                    <button
                      type="button"
                      className={`inline-flex min-h-8 w-full items-center gap-1 px-2 py-1 hover:text-tx max-md:min-h-11 ${numeric(c) ? 'justify-end' : ''} ${active ? 'text-tx' : ''}`}
                      title={`Sort by ${c.label}`}
                      onClick={() =>
                        setSort(
                          active
                            ? { key: c.key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
                            : { key: c.key, dir: numeric(c) ? 'desc' : 'asc' },
                        )
                      }
                    >
                      {c.label}
                      {active ? <SortIcon size={12} aria-hidden="true" /> : null}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i} className="border-b border-bd/60 last:border-b-0">
                {data.columns.map((c) => (
                  <td
                    key={c.key}
                    className={`px-2 py-1 align-top ${numeric(c) ? 'text-right font-mono whitespace-nowrap tabular-nums' : 'max-w-[40ch] min-w-[12ch] break-words'}`}
                  >
                    {formatValue(r[c.key], c.format)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollX>
      {rows.length > TABLE_ROWS ? (
        <button type="button" className="mt-1 text-[12px] text-ac hover:underline" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${rows.length} rows`}
        </button>
      ) : null}
    </div>
  );
}

const W = 600;
const H = 160;

/** The x position (0–1) of each row: by time on a time axis, else evenly spaced in the middle of its slot. */
export function xPositions(data: ChatData): number[] {
  const n = data.rows.length;
  const xc = data.columns.find((c) => c.key === data.x);
  if (xc?.format === 'time' && data.type === 'line' && n > 1) {
    const t = data.rows.map((r) => Date.parse(String(r[data.x!] ?? '')));
    if (t.every(Number.isFinite)) {
      const [lo, hi] = [Math.min(...t), Math.max(...t)];
      if (hi > lo) return t.map((v) => (v - lo) / (hi - lo));
    }
  }
  if (data.type === 'line') return data.rows.map((_, i) => (n === 1 ? 0.5 : i / (n - 1)));
  return data.rows.map((_, i) => (i + 0.5) / n);
}

/** The value range of the chart: 0 to the largest value (stacked: the largest sum); below 0 when a value is. */
export function yRange(data: ChatData): [number, number] {
  let lo = 0;
  let hi = 0;
  for (const r of data.rows) {
    const vs = data.series.map((k) => num(r[k]) ?? 0);
    if (data.type === 'stacked') {
      hi = Math.max(
        hi,
        vs.filter((v) => v > 0).reduce((a, b) => a + b, 0),
      );
      lo = Math.min(
        lo,
        vs.filter((v) => v < 0).reduce((a, b) => a + b, 0),
      );
    } else {
      hi = Math.max(hi, ...vs);
      lo = Math.min(lo, ...vs);
    }
  }
  return hi === lo ? [lo, lo + 1] : [lo, hi];
}

export function DataChart({ data, title }: { data: ChatData; title: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const cols = new Map(data.columns.map((c) => [c.key, c]));
  const xc = data.x ? cols.get(data.x) : undefined;
  const xs = xPositions(data);
  const [lo, hi] = yRange(data);
  const y = (v: number) => H - ((v - lo) / (hi - lo)) * H;
  const series = data.series.map((k, i) => ({ key: k, col: cols.get(k), color: seriesColor(cols.get(k), i) }));
  // One unit for the axis when every series shares a format.
  const yFormat = series.every((s) => s.col?.format === series[0]?.col?.format)
    ? (series[0]?.col?.format ?? 'number')
    : 'number';
  const xLabel = (i: number) => formatValue(data.x ? data.rows[i]?.[data.x] : i + 1, xc?.format ?? 'text');
  const n = data.rows.length;
  const slot = W / Math.max(1, n);
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const at = (e.clientX - box.left) / box.width;
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i]! - at) < Math.abs(xs[best]! - at)) best = i;
    setHover(best);
  };
  const shown = hover !== null ? data.rows[hover] : undefined;
  const ticks = n <= 3 ? data.rows.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1];
  const tickLabels = axisLabels(
    ticks.map((i) => (data.x ? data.rows[i]?.[data.x] : i + 1)),
    xc?.format ?? 'text',
  );
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-1.5" onPointerLeave={() => setHover(null)}>
      {/* The tooltip: the hovered x and every series' value, in the series' colours. */}
      <div
        className="flex min-h-5 flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-[12px] text-tx2"
        aria-live="polite"
        data-testid="chart-tooltip"
      >
        {shown ? (
          <>
            <span className="text-tx">{xLabel(hover!)}</span>
            {series.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ background: s.color }} />
                <span className="font-sans">{s.col?.label ?? s.key}</span>
                <span className="text-tx">{formatValue(shown[s.key], s.col?.format ?? 'number')}</span>
              </span>
            ))}
          </>
        ) : (
          <span className="text-tx3">
            {`max ${formatValue(hi, yFormat)}`}
            {lo < 0 ? ` · min ${formatValue(lo, yFormat)}` : ''}
          </span>
        )}
      </div>
      <div
        className="relative h-[160px] touch-none border-b border-bd max-md:h-[140px]"
        role="img"
        aria-label={`${title}: ${data.type} chart of ${series.map((s) => s.col?.label ?? s.key).join(', ')} over ${n} ${n === 1 ? 'point' : 'points'}`}
        data-testid="data-chart"
        data-type={data.type}
        onPointerMove={onMove}
        onPointerDown={onMove}
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-bd opacity-60" />
        <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-bd opacity-60" />
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full overflow-visible"
          aria-hidden="true"
        >
          {data.type === 'line'
            ? series.map((s) => (
                <path
                  key={s.key}
                  d={linePath(
                    data.rows.map((r) => num(r[s.key])),
                    xs,
                    y,
                  )}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              ))
            : data.rows.map((r, i) => {
                const pad = Math.min(slot * 0.15, 6);
                const left = xs[i]! * W - slot / 2 + pad;
                const width = Math.max(1, slot - 2 * pad);
                const fade = hover === null || hover === i ? 1 : 0.55;
                if (data.type === 'stacked') {
                  let up = 0;
                  let down = 0;
                  return (
                    <g key={i} opacity={fade}>
                      {series.map((s) => {
                        const v = num(r[s.key]) ?? 0;
                        if (v === 0) return null;
                        const from = v > 0 ? up : down;
                        if (v > 0) up += v;
                        else down += v;
                        const [a, b] = [y(from), y(from + v)];
                        return (
                          <rect
                            key={s.key}
                            x={left}
                            width={width}
                            y={Math.min(a, b)}
                            height={Math.max(1, Math.abs(a - b))}
                            fill={s.color}
                          />
                        );
                      })}
                    </g>
                  );
                }
                const each = width / Math.max(1, series.length);
                return (
                  <g key={i} opacity={fade}>
                    {series.map((s, j) => {
                      const v = num(r[s.key]);
                      if (v === null || v === 0) return null;
                      const [a, b] = [y(0), y(v)];
                      return (
                        <rect
                          key={s.key}
                          x={left + j * each}
                          width={Math.max(1, each - (series.length > 1 ? 1 : 0))}
                          y={Math.min(a, b)}
                          height={Math.max(1, Math.abs(a - b))}
                          fill={s.color}
                        />
                      );
                    })}
                  </g>
                );
              })}
        </svg>
        {hover !== null ? (
          <div
            className="pointer-events-none absolute inset-y-0 w-px bg-tx3"
            style={{ left: `${xs[hover]! * 100}%` }}
            aria-hidden="true"
          />
        ) : null}
        {hover !== null && data.type === 'line'
          ? series.map((s) => {
              const v = num(data.rows[hover]![s.key]);
              return v === null ? null : (
                <span
                  key={s.key}
                  className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-s1"
                  style={{ left: `${xs[hover]! * 100}%`, top: `${(y(v) / H) * 100}%`, background: s.color }}
                  aria-hidden="true"
                />
              );
            })
          : null}
      </div>
      <div className="flex justify-between gap-2 font-mono text-[11px] text-tx3">
        {ticks.map((i, k) => (
          <span key={i} className="min-w-0 truncate">
            {tickLabels[k]}
          </span>
        ))}
      </div>
      {series.length > 1 ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx2"
          data-testid="chart-legend"
        >
          {series.map((s) => (
            <span key={s.key} className="inline-flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2.5 shrink-0 rounded-full"
                style={{ background: s.color }}
              />
              <span className="truncate">{s.col?.label ?? s.key}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The x-axis labels of a chart in one format (VM-1261): on a time axis that is not all today every label carries its
 * date (`7 Dec 02:03 · 7 Dec 13:45 · 8 Dec 01:47`, never a bare `01:47` after midnight).
 */
export function axisLabels(
  values: readonly (ChatDataValue | undefined)[],
  format: DataFormat,
  now = Date.now(),
): string[] {
  if (format !== 'time') return values.map((v) => formatValue(v, format));
  const iso = (v: ChatDataValue | undefined) =>
    typeof v === 'number' ? new Date(v).toISOString() : typeof v === 'string' ? v : null;
  const today = new Date(now).toDateString();
  const allToday = values.every((v) => {
    const t = iso(v);
    return t !== null && new Date(t).toDateString() === today;
  });
  return values.map((v) => {
    const t = iso(v);
    return t === null || t === '' ? '–' : timeLabel(t, now, !allToday);
  });
}

/** A line through the values; a missing value breaks it, a lone point becomes a short dash. */
export function linePath(values: readonly (number | null)[], xs: readonly number[], y: (v: number) => number): string {
  const runs: [number, number][][] = [];
  let open = false;
  values.forEach((v, i) => {
    if (v === null) {
      open = false;
      return;
    }
    const pt: [number, number] = [xs[i]! * W, y(v)];
    if (open) runs.at(-1)!.push(pt);
    else runs.push([pt]);
    open = true;
  });
  const r = (n: number) => Math.round(n * 10) / 10;
  return runs
    .map((run) => {
      const pts =
        run.length === 1 ? [[run[0]![0] - 1.5, run[0]![1]] as const, [run[0]![0] + 1.5, run[0]![1]] as const] : run;
      return pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${r(px)} ${r(py)}`).join(' ');
    })
    .join(' ');
}
