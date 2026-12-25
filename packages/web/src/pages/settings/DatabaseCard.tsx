/**
 * Settings › Diagnostics › Database statistics (task VM-1137, part 3 of VM-1065; closed until opened and only in expert
 * mode, VM-2790) from `GET /system/db`: the master database's size, WAL,
 * free pages and the last minute's write/read latency and lock failures as tiles; size, WAL, write p95 and read p95
 * over 24 h / 7 d / 30 d as small multiples (one measure per chart, each on its own scale, crosshair readout); the 10
 * biggest tables with growth per day; the tables that grow with use with the setting that bounds each (a link to it);
 * the statements with the most total time, with Reset. Next to the master's memory (`MasterHistoryCard`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DbStats, DbStatsRange, DbStatsSample, DbTableStats } from '@vibem/shared';
import { useState, type PointerEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { platformHref } from '../../ui/settingsSearchModel.js';
import { FoldCard } from '../../ui/FoldCard.js';
import { Note, QueryLoadError, Pill } from '../../ui/kit.js';
import { Button, Segmented } from '../controls.js';
import { historyTime } from '../NodeHistoryCard.js';

export const DB_RANGES = ['24h', '7d', '30d'] as const satisfies readonly DbStatsRange[];
export const dbStatsKey = (range: DbStatsRange) => ['system', 'db', range] as const;

/** `1.2 GB`, `340 MB`, `12 KB`. */
export function dbBytes(n: number): string {
  const a = Math.abs(n);
  if (a >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (a >= 10 * 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (a >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (a >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** `0.42 ms`, `12 ms`, `1.3 s`; `–` for none. */
export function dbMs(v: number | null | undefined): string {
  if (v === null || v === undefined) return '–';
  if (v >= 1000) return `${(v / 1000).toFixed(1)} s`;
  if (v >= 10) return `${Math.round(v)} ms`;
  return `${v.toFixed(2)} ms`;
}

/** `+1.2 MB/day`, `+340 rows/day`; null = not enough history. */
export function perDayText(v: number | null, unit: 'bytes' | 'rows'): string | null {
  if (v === null) return null;
  const sign = v < 0 ? '−' : '+';
  const abs = Math.abs(v);
  return `${sign}${unit === 'bytes' ? dbBytes(abs) : abs.toLocaleString('en-US')}${unit === 'rows' ? ' rows' : ''}/day`;
}

type Measure = {
  key: string;
  label: string;
  value: (s: DbStatsSample) => number | null;
  text: (v: number) => string;
};

const MEASURES: readonly Measure[] = [
  { key: 'size', label: 'Database size', value: (s) => s.file_bytes, text: dbBytes },
  { key: 'wal', label: 'WAL (highest)', value: (s) => s.wal_max_bytes, text: dbBytes },
  { key: 'write', label: 'Write transaction p95', value: (s) => s.write_p95_ms, text: dbMs },
  { key: 'read', label: 'Read p95', value: (s) => s.read_p95_ms, text: dbMs },
];

const W = 600;
const H = 96;

/**
 * SVG paths of one measure from 0 (bottom) to `top` (top), one per run of consecutive buckets; a missing bucket or
 * value breaks the line, a lone bucket is a short dash.
 */
export function valuePaths(
  samples: readonly DbStatsSample[],
  value: (s: DbStatsSample) => number | null,
  top: number,
  from: number,
  to: number,
  stepMs: number,
): string[] {
  const span = Math.max(1, to - from);
  const runs: [number, number][][] = [];
  let prev: number | null = null;
  for (const s of samples) {
    const at = Date.parse(s.at);
    const v = value(s);
    if (v === null || !Number.isFinite(at)) {
      prev = null;
      continue;
    }
    const pt: [number, number] = [((at + stepMs / 2 - from) / span) * W, H - (Math.min(v, top) / top) * H];
    if (prev !== null && at - prev <= stepMs * 1.5) runs.at(-1)!.push(pt);
    else runs.push([pt]);
    prev = at;
  }
  const r = (n: number) => Math.round(n * 10) / 10;
  return runs.map((run) => {
    const pts =
      run.length === 1 ? [[run[0]![0] - 1.5, run[0]![1]] as const, [run[0]![0] + 1.5, run[0]![1]] as const] : run;
    return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${r(x)} ${r(y)}`).join(' ');
  });
}

/** The scale top of a measure: its highest value with 10 % room; 1 when there is none. */
export function scaleTop(values: readonly (number | null)[]): number {
  const max = Math.max(0, ...values.filter((v): v is number => v !== null));
  return max > 0 ? max * 1.1 : 1;
}

function nearest(samples: readonly DbStatsSample[], ms: number, stepMs: number): DbStatsSample | null {
  let best: DbStatsSample | null = null;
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

/** Small multiples: one measure per chart on its own scale, a shared crosshair and the bucket's values on hover. */
function DbCharts({ s }: { s: DbStats }) {
  const h = s.history;
  const [hover, setHover] = useState<number | null>(null);
  const step = h.step_s * 1000;
  const from = Date.parse(h.since);
  const to = Math.max(Date.parse(s.at), from + step);
  const shown = hover !== null ? nearest(h.samples, hover, step) : null;
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width > 0) setHover(from + ((e.clientX - box.left) / box.width) * (to - from));
  };
  const crossX = shown ? ((Date.parse(shown.at) + step / 2 - from) / (to - from)) * 100 : null;
  return (
    <div className="flex flex-col gap-3 px-4 py-3" onPointerLeave={() => setHover(null)}>
      <div className="flex h-5 items-baseline justify-between gap-3 font-mono text-[12px] text-tx2" aria-live="polite">
        <span className="truncate" data-testid="db-history-at">
          {shown ? historyTime(shown.at, h.range) : `Per ${h.by === '1m' ? 'minute' : '15 minutes'}`}
        </span>
        <span className="shrink-0 text-tx3">{historyTime(h.since, h.range)} – now</span>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {MEASURES.map((m) => {
          const values = h.samples.map(m.value);
          const top = scaleTop(values);
          const paths = valuePaths(h.samples, m.value, top, from, to, step);
          const latest = [...h.samples].reverse().find((x) => m.value(x) !== null);
          const at = shown ?? latest;
          const v = at ? m.value(at) : null;
          return (
            <section key={m.key} aria-label={`${m.label} history`} className="flex min-w-0 flex-col gap-1">
              <div className="flex items-baseline justify-between gap-3 text-[12px]">
                <span className="truncate font-medium text-tx">{m.label}</span>
                <span className="shrink-0 font-mono text-tx2" data-testid={`db-history-${m.key}`}>
                  {v !== null ? m.text(v) : '–'}
                </span>
              </div>
              {/* The scale's top value, above the plot: inside it the line runs through it (VM-2790). */}
              <span className="h-2.5 text-right font-mono text-[10px] leading-none text-tx3">
                {values.some((x) => x !== null) ? m.text(top) : ''}
              </span>
              <div
                className="relative h-[72px] touch-none border-b border-bd"
                role="img"
                aria-label={`${m.label}, ${h.range}: ${latest && v !== null ? `latest ${m.text(m.value(latest)!)}` : 'no data'}`}
                onPointerMove={onMove}
                onPointerDown={onMove}
              >
                <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-bd opacity-60" />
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
                {crossX !== null && shown && m.value(shown) !== null && (
                  <span
                    className="pointer-events-none absolute size-2 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-s1"
                    style={{
                      left: `${crossX}%`,
                      bottom: `${(Math.min(m.value(shown)!, top) / top) * 100}%`,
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

function Tile({ label, value, sub, testId }: { label: string; value: string; sub?: string | null; testId: string }) {
  return (
    <div className="min-w-0 rounded-md border border-bd bg-s2 px-3 py-2" data-testid={testId}>
      <div className="truncate text-[12px] text-tx2">{label}</div>
      <div className="font-mono text-[17px] leading-6 font-semibold">{value}</div>
      {sub ? <div className="truncate text-[11px] text-tx3">{sub}</div> : null}
    </div>
  );
}

const NUM = 'text-right font-mono tabular-nums';

/**
 * Biggest tables (VM-1254): the name is the key column and wraps instead of being cut; on phones Growth moves under
 * it instead of sitting off-screen beside Rows and Size.
 */
function TableRows({ rows }: { rows: readonly DbTableStats[] }) {
  const growth = (t: DbTableStats) => perDayText(t.bytes_per_day, 'bytes') ?? perDayText(t.rows_per_day, 'rows') ?? '–';
  return (
    <div className="overflow-x-auto px-4 pb-3">
      <table className="w-full border-collapse text-[13px] md:min-w-[420px]" data-testid="db-tables">
        <thead>
          <tr className="text-[12px] text-tx3">
            <th className="py-1 font-normal">Table</th>
            <th className={`py-1 pl-3 font-normal ${NUM}`}>Rows</th>
            <th className={`py-1 pl-3 font-normal ${NUM}`}>Size</th>
            <th className={`py-1 pl-3 font-normal max-md:hidden ${NUM}`}>Growth</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.name} className="border-t border-bd">
              <td className="py-1 align-top font-mono text-[12px] [overflow-wrap:anywhere]" title={t.name}>
                {t.name}
                <span className="block font-sans text-[11px] text-tx3 md:hidden">{`growth ${growth(t)}`}</span>
              </td>
              <td className={`py-1 pl-3 align-top ${NUM}`}>{t.rows.toLocaleString('en-US')}</td>
              <td className={`py-1 pl-3 align-top whitespace-nowrap ${NUM}`}>
                {t.bytes !== null ? dbBytes(t.bytes) : '–'}
              </td>
              <td className={`py-1 pl-3 align-top text-tx2 max-md:hidden ${NUM}`}>{growth(t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Subhead({ children, right }: { children: string; right?: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 border-t border-bd px-4 pt-2">
      <h3 className="text-[12px] font-semibold text-tx2">{children}</h3>
      {right}
    </div>
  );
}

export function DatabaseCard({ startOpen = false }: { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [range, setRange] = useState<DbStatsRange>('24h');
  const client = useQueryClient();
  const q = useQuery({
    queryKey: dbStatsKey(range),
    queryFn: () => api.ops.getDbStats({ query: { range } }) as Promise<DbStats>,
    refetchInterval: range === '24h' ? 60_000 : 300_000,
    enabled: open,
  });
  const reset = useMutation({
    mutationFn: () => api.ops.resetDbQueries({}),
    onSuccess: () => client.invalidateQueries({ queryKey: ['system', 'db'] }),
  });
  const s = q.data;
  const t = s?.timing ?? null;
  return (
    <FoldCard
      title="Database statistics"
      hint="Size, latency, biggest tables, slowest statements"
      open={open}
      onToggle={setOpen}
      right={<Segmented label="Database history range" value={range} options={DB_RANGES} onChange={setRange} />}
    >
      {q.error ? (
        <QueryLoadError what="the database figures" q={q} />
      ) : !s ? (
        <Note>Loading…</Note>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 px-4 pt-3 md:grid-cols-3 xl:grid-cols-6" data-testid="db-tiles">
            <Tile
              testId="db-size"
              label="Size"
              value={dbBytes(s.file_bytes)}
              sub={perDayText(s.file_bytes_per_day, 'bytes') ?? 'growth after an hour'}
            />
            <Tile testId="db-wal" label="WAL" value={dbBytes(s.wal_bytes)} sub={`journal ${s.journal_mode}`} />
            <Tile
              testId="db-free"
              label="Free pages"
              value={dbBytes(s.freelist_pages * s.page_size)}
              sub={`${s.freelist_pages.toLocaleString('en-US')} of ${s.page_count.toLocaleString('en-US')}`}
            />
            <Tile
              testId="db-write"
              label="Write p95"
              value={dbMs(t?.write_p95_ms)}
              sub={
                t
                  ? `max ${dbMs(t.write_max_ms)} · ${t.write_count ?? 0}/min`
                  : s.queries
                    ? 'first minute…'
                    : 'timing off'
              }
            />
            <Tile
              testId="db-read"
              label="Read p95"
              value={dbMs(t?.read_p95_ms)}
              sub={t ? `${t.read_count ?? 0}/min` : null}
            />
            <Tile
              testId="db-locks"
              label="Lock failures"
              value={t ? String(t.lock_failures ?? 0) : '–'}
              sub="last minute"
            />
          </div>
          <DbCharts key={range} s={s} />
          <Subhead right={<span className="text-[12px] text-tx3">{`${s.table_count} tables · ${s.sizes_from}`}</span>}>
            Biggest tables
          </Subhead>
          <TableRows rows={s.tables.slice(0, 10)} />
          <Subhead>Growing with use</Subhead>
          <ul className="px-4 pb-3" data-testid="db-unbounded">
            {s.unbounded.map((u) => (
              <li
                key={u.name}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 border-t border-bd py-1.5 text-[13px] first:border-t-0"
              >
                <span className="font-mono text-[12px]">{u.name}</span>
                <span className="text-tx3">{u.label}</span>
                <span className="ml-auto font-mono text-[12px] text-tx2 tabular-nums">
                  {[
                    u.rows.toLocaleString('en-US') + ' rows',
                    u.bytes !== null ? dbBytes(u.bytes) : null,
                    perDayText(u.rows_per_day, 'rows'),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span className="basis-full text-[12px] [overflow-wrap:anywhere]">
                  {u.bounded ? (
                    <span className="text-tx3">{u.retention}</span>
                  ) : (
                    // Status with a label, not color alone; the retention text wraps on a phone.
                    <span className="text-tx2">
                      <span className="font-semibold text-yellow">Unbounded</span>
                      {u.retention === 'none' ? null : ` · ${u.retention.replace(/^none \((.*)\)$/, '$1')}`}
                    </span>
                  )}
                  {u.setting ? (
                    <>
                      {' · '}
                      <Link className="text-blue hover:underline" to={platformHref({ kind: 'setting', id: u.setting })}>
                        {u.setting}
                      </Link>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
          <Subhead
            right={
              s.queries ? (
                <Button onClick={() => reset.mutate()} disabled={reset.isPending}>
                  Reset
                </Button>
              ) : null
            }
          >
            Slowest statements
          </Subhead>
          {reset.error ? <Note tone="red">{errorMessage(reset.error)}</Note> : null}
          {!s.queries ? (
            <Note>Query timing is off (VIBEM_DB_TIMING=0).</Note>
          ) : (
            <div className="px-4 pb-3">
              <p className="pb-1 text-[12px] text-tx3">
                {`By total time since ${historyTime(s.queries.since, '7d')} · ${s.queries.statements} distinct statements`}
              </p>
              <ol data-testid="db-queries">
                {s.queries.top.map((x, i) => (
                  <li key={`${x.kind}:${x.sql}`} className="border-t border-bd py-1.5 first:border-t-0">
                    <div className="flex flex-wrap items-baseline gap-x-3 font-mono text-[12px] text-tx2 tabular-nums">
                      <span className="text-tx3">{i + 1}</span>
                      <Pill tone={x.kind === 'write' ? 'blue' : 'gray'}>{x.kind}</Pill>
                      <span>{`${x.count.toLocaleString('en-US')}×`}</span>
                      <span>{`total ${dbMs(x.total_ms)}`}</span>
                      <span>{`p95 ${dbMs(x.p95_ms)}`}</span>
                      <span>{`max ${dbMs(x.max_ms)}`}</span>
                    </div>
                    <code className="block font-mono text-[12px] break-all text-tx">{x.sql}</code>
                  </li>
                ))}
              </ol>
            </div>
          )}
          <p className="border-t border-bd px-4 py-2 text-[11px] text-tx3">
            <span className="block max-w-[72ch]">
              {`Sampled every minute, tables every 15 minutes (last ${historyTime(s.tables_at ?? s.at, '7d')}); cost ${dbMs(s.cost_ms.sample)} per sample, ${dbMs(s.cost_ms.tables)} per table measurement.`}
            </span>
          </p>
        </>
      )}
    </FoldCard>
  );
}
