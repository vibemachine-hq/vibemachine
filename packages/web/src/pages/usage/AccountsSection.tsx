/**
 * The Usage page's account section (task VM-1008, SPEC §17.8): per account its plan, the provider-reported use of the
 * 5 h and weekly windows with their resets, VibeMachine's cost and the estimated capacity of a window, a forecast of
 * when the window runs out at the current pace (or that it resets first), and a chart of both windows' use over the
 * range with the periods the account was at its limit.
 */
import { useQuery } from '@tanstack/react-query';
import {
  planLabel,
  type AccountUsage,
  type AccountUsageQuery,
  type AccountUsageReport,
  type AccountUsageSample,
  type AccountUsageWindow,
} from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { AccountDot } from '../../ui/accountColors.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { CsvButton, csvName, type CsvCell } from '../../ui/csv.js';
import { capacityLabel, resetLabel } from '../AccountsPage.js';

export const accountUsageKey = (q: AccountUsageQuery) =>
  ['usage', 'accounts', q.range ?? null, q.since ?? null, q.until ?? null] as const;

/** The history as CSV rows (VM-1012): one per account and bucket, use in percent. */
export function accountsCsv(r: Pick<AccountUsageReport, 'accounts'>): CsvCell[][] {
  const pctOf = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 10);
  return [
    ['account', 'provider', 'plan', 'bucket_start', 'five_hour_pct', 'weekly_pct', 'limited_min'],
    ...r.accounts.flatMap((a) =>
      a.history.map((h) => [a.name, a.provider, a.plan, h.at, pctOf(h.five_hour), pctOf(h.weekly), h.limited_min]),
    ),
  ];
}

const WINDOW_LABEL: Record<AccountUsageWindow['key'], string> = { five_hour: '5 h window', weekly: 'Weekly window' };
/** Series colours (validated pair: blue and the accent; the weekly line is also dashed). */
const SERIES = {
  five_hour: { label: '5 h', color: 'var(--blue)', dash: undefined },
  weekly: { label: 'weekly', color: 'var(--ac)', dash: '5 3' },
} as const;

/** `2 h 10 min`, `45 min`, `3 days`. */
export function minutesLabel(min: number): string {
  if (min < 60) return `${Math.round(min)} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h${min % 60 ? ` ${Math.round(min % 60)} min` : ''}`;
  return `${Math.round(h / 24)} days`;
}

/** The forecast line of a window: when it runs out, or that it resets first; null without a pace yet. */
export function forecastText(
  w: AccountUsageWindow,
  now = Date.now(),
): { text: string; tone: 'red' | 'yellow' | null } | null {
  if (!w.forecast) return null;
  if (w.forecast.resets_first) return { text: 'At this pace it resets first', tone: null };
  const at = Date.parse(w.forecast.exhaust_at);
  if (at <= now + 60_000) return { text: 'Used up', tone: 'red' };
  const soon = at - now < 3_600_000;
  return { text: `At this pace it runs out ${resetLabel(w.forecast.exhaust_at, now)}`, tone: soon ? 'red' : 'yellow' };
}

const pct = (u: number | null) => (u === null ? null : Math.round(Math.min(1, u) * 100));

function WindowRow({ w, color, now }: { w: AccountUsageWindow; color: string; now: number }) {
  const p = pct(w.utilization);
  const level =
    p === null ? 'text-tx3' : p >= 90 ? 'font-semibold text-red' : p >= 70 ? 'font-semibold text-yellow' : '';
  const f = forecastText(w, now);
  return (
    <div className="min-w-0" data-testid={`account-window-${w.key}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
        <span className="text-tx2">{WINDOW_LABEL[w.key]}</span>
        <span className="whitespace-nowrap text-tx3">
          <span className={`font-mono ${level}`}>{p === null ? 'unknown' : `${p}%`}</span>
          {w.resets_at ? ` · resets ${resetLabel(w.resets_at, now)}` : ''}
        </span>
      </div>
      <span
        className="mt-1 block h-1.5 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={p === null ? `${WINDOW_LABEL[w.key]}: unknown` : `${WINDOW_LABEL[w.key]}: ${p}% used`}
        aria-valuenow={p ?? undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {p !== null ? (
          <span className="block h-full rounded-full" style={{ width: `${p}%`, background: color }} />
        ) : null}
      </span>
      <div className="mt-0.5 text-[11px] break-words text-tx3">
        <span className="font-mono">{capacityLabel(w.used_usd)}</span> via VibeMachine
        {w.capacity_usd !== null ? (
          <>
            {' · holds about '}
            <span className="font-mono">{capacityLabel(w.capacity_usd)}</span>
          </>
        ) : null}
      </div>
      {f ? (
        <div
          className={`text-[11px] ${f.tone === 'red' ? 'font-semibold text-red' : f.tone === 'yellow' ? 'text-yellow' : 'text-tx3'}`}
        >
          {f.text}
        </div>
      ) : null}
    </div>
  );
}

/** Time label of a history bucket. */
function atLabel(iso: string, stepS: number): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return stepS < 3600
    ? `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
    : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

const W = 600;
const H = 120;

/** Line points of one series; a gap (unknown bucket) breaks the line. */
/**
 * The at-limit bands of a history (VM-1262): each limited slot covers the half-way points to its neighbours; contiguous
 * limited slots merge into one band (no darker overlaps) and every band is clipped to the plot, [0, w] — the first and
 * last slots get half bands, nothing reaches past the chart.
 */
export function limitBands(history: readonly Pick<AccountUsageSample, 'limited_min'>[], w: number): [number, number][] {
  const slots = history.length;
  if (!slots) return [];
  const half = slots <= 1 ? w / 2 : w / (slots - 1) / 2;
  const at = (i: number) => (slots <= 1 ? w / 2 : (i / (slots - 1)) * w);
  const bands: [number, number][] = [];
  history.forEach((s, i) => {
    if (!s.limited_min) return;
    const from = Math.max(0, at(i) - half);
    const to = Math.min(w, at(i) + half);
    const last = bands.at(-1);
    if (last && from <= last[1] + 1e-9) last[1] = Math.max(last[1], to);
    else bands.push([from, to]);
  });
  return bands;
}

export function linePaths(
  history: readonly AccountUsageSample[],
  key: 'five_hour' | 'weekly',
  slots: number,
): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  history.forEach((s, i) => {
    const v = s[key];
    if (v === null) {
      if (cur.length) out.push(cur.join(' '));
      cur = [];
      return;
    }
    const x = slots <= 1 ? W / 2 : (i / (slots - 1)) * W;
    const y = H - Math.min(1, v) * H;
    cur.push(`${cur.length ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (cur.length) out.push(cur.join(' '));
  return out;
}

function HistoryChart({ a, stepS }: { a: AccountUsage; stepS: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const h = a.history;
  if (!h.length)
    return <p className="text-[12px] text-tx3">No history in this range yet: it fills in every 5 minutes.</p>;
  const shown = hover === null ? null : h[hover];
  const slots = h.length;
  const x = (i: number) => (slots <= 1 ? W / 2 : (i / (slots - 1)) * W);
  const latest = h.at(-1)!;
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center justify-between gap-2 text-[11px] text-tx3" aria-live="polite">
        {shown ? (
          <span className="truncate">
            {atLabel(shown.at, stepS)} · 5 h <span className="font-mono text-tx">{pct(shown.five_hour) ?? '—'}%</span> ·
            weekly <span className="font-mono text-tx">{pct(shown.weekly) ?? '—'}%</span>
            {shown.limited_min ? ` · limited ${minutesLabel(shown.limited_min)}` : ''}
          </span>
        ) : (
          <span className="truncate">
            {a.limited_min
              ? `At its limit ${minutesLabel(a.limited_min)} in this range`
              : 'Never at its limit in this range'}
          </span>
        )}
        <span className="shrink-0">100%</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="block h-[96px] w-full overflow-visible border-b border-bd"
        role="img"
        aria-label={`${a.name}: use of the 5 h and weekly windows over the range; latest 5 h ${pct(latest.five_hour) ?? 'unknown'}%, weekly ${pct(latest.weekly) ?? 'unknown'}%; at its limit ${minutesLabel(a.limited_min)}`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left) / r.width) * (slots - 1));
          setHover(Math.max(0, Math.min(slots - 1, i)));
        }}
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
        {limitBands(h, W).map(([from, to]) => (
          <rect
            key={from}
            data-limited=""
            x={from}
            width={to - from}
            y={0}
            height={H}
            fill="color-mix(in srgb, var(--red) 16%, transparent)"
          />
        ))}
        {(['five_hour', 'weekly'] as const).map((k) =>
          linePaths(h, k, slots).map((d, j) => (
            <path
              key={`${k}-${j}`}
              d={d}
              fill="none"
              stroke={SERIES[k].color}
              strokeWidth={2}
              strokeDasharray={SERIES[k].dash}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )),
        )}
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
      <div className="flex justify-between font-mono text-[11px] text-tx3">
        <span>{atLabel(h[0]!.at, stepS)}</span>
        <span>{atLabel(latest.at, stepS)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-tx2" aria-label="Legend">
        {(['five_hour', 'weekly'] as const).map((k) => (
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
        <span className="inline-flex items-center gap-1">
          <span
            className="inline-block h-2.5 w-3 rounded-sm"
            style={{ background: 'color-mix(in srgb, var(--red) 30%, transparent)' }}
            aria-hidden="true"
          />
          at its limit
        </span>
      </div>
    </div>
  );
}

function AccountBlock({ a, stepS, now }: { a: AccountUsage; stepS: number; now: number }) {
  return (
    <section
      aria-label={`Account ${a.name}`}
      data-testid="usage-account"
      className={`flex min-w-0 flex-col gap-2.5 rounded-md border border-bd bg-s1 p-3 ${a.enabled ? '' : 'opacity-70'}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <AccountDot color={a.color} />
        <span className="min-w-0 truncate text-[13px] font-semibold" title={a.name}>
          {a.name}
        </span>
        <span className="text-[12px] text-tx3">{a.provider}</span>
        {a.plan ? (
          <Pill title={a.plan_source === 'owner' ? 'Plan set by you' : 'Plan read from the provider'}>
            {planLabel(a.plan)}
          </Pill>
        ) : (
          <Pill title="The plan is not known yet">plan unknown</Pill>
        )}
        {a.limited_until ? <Pill tone="red">{`limited until ${resetLabel(a.limited_until, now)}`}</Pill> : null}
        {!a.enabled ? <Pill>off</Pill> : null}
      </div>
      <div className="grid min-w-0 grid-cols-2 gap-3 max-sm:grid-cols-1">
        {a.windows.map((w) => (
          <WindowRow key={w.key} w={w} color={SERIES[w.key].color} now={now} />
        ))}
      </div>
      <HistoryChart a={a} stepS={stepS} />
    </section>
  );
}

export function AccountsSection({ query, slug = '' }: { query: AccountUsageQuery; slug?: string }) {
  const q = useQuery({
    queryKey: accountUsageKey(query),
    queryFn: () => api.ops.getAccountUsage({ query }) as Promise<AccountUsageReport>,
    refetchInterval: query.until ? false : 60_000,
  });
  const now = Date.now();
  return (
    <Card>
      <CardHeader
        title="Accounts"
        right={
          <>
            <span className="text-tx3 max-md:hidden">limit windows as the provider reports them</span>
            <CsvButton
              what="the account history"
              name={csvName('usage', 'accounts', slug)}
              rows={q.data ? () => accountsCsv(q.data) : null}
            />
          </>
        }
        wrap
      />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : q.data.accounts.length === 0 ? (
        <Note>No accounts yet.</Note>
      ) : (
        <div className="grid min-w-0 gap-3 p-4 max-md:p-3 min-[1100px]:grid-cols-2">
          {q.data.accounts.map((a) => (
            <AccountBlock key={a.id} a={a} stepS={q.data.step_s} now={now} />
          ))}
        </div>
      )}
    </Card>
  );
}
