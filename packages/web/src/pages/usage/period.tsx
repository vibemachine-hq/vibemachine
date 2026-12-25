/**
 * The Usage page's one period control (task VM-1012): today, 24 hours, 7 days, 30 days or a custom pair of days, all
 * sections fed from it, and the previous period of the same length right before it for the deltas (`▲ 12%`). The
 * period lives in the URL: `range` (`today`, `24h`, `7d` default, `30d`, `custom`) and for custom `from`/`to`
 * (`YYYY-MM-DD`, local days, `to` included).
 */
import type { QueryClient } from '@tanstack/react-query';
import { createContext, useContext } from 'react';
import { toneVar } from '../../ui/kit.js';

export const USAGE_PERIODS = ['today', '24h', '7d', '30d', 'custom'] as const;
export type UsagePeriodKey = (typeof USAGE_PERIODS)[number];
export const PERIOD_LABEL: Record<UsagePeriodKey, string> = {
  today: 'Today',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  custom: 'Custom',
};

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PRESET_MS = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY } as const;
/** Longest custom period (the master keeps per-minute usage; history charts step by a day beyond 45). */
export const MAX_CUSTOM_DAYS = 366;

export interface UsagePeriod {
  key: UsagePeriodKey;
  /** Names the period while its window moves with the clock (see {@link UsageWindow}). */
  id: string;
  /** ISO start. */
  since: string;
  /** ISO end; null = open up to now (the presets and today: new usage keeps arriving). */
  until: string | null;
  /** Length in ms (until or now minus since). */
  ms: number;
  /** Chart buckets. */
  by: 'hour' | 'day';
  /** "7 days", "today", "1 Nov – 20 Nov". */
  label: string;
  /** Custom days as given (`YYYY-MM-DD`). */
  from: string;
  to: string;
}

/** `YYYY-MM-DD` of a local day. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight of `YYYY-MM-DD`; NaN for anything else. */
export function parseDay(s: string | null): number {
  const m = s ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) : null;
  if (!m) return NaN;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getMonth() === Number(m[2]) - 1 ? d.getTime() : NaN;
}

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** The local midnight after `ms`'s day (DST-safe: not + 24 h). */
const nextDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
};

function shortDay(ms: number, withYear: boolean): string {
  return new Date(ms).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
  });
}

/** The period of the URL's `range`/`from`/`to`; `now` rounded to the minute so query keys stay stable. */
export function periodOf(params: URLSearchParams, nowMs = Date.now()): UsagePeriod {
  const now = Math.floor(nowMs / MINUTE) * MINUTE;
  const raw = params.get('range');
  const key: UsagePeriodKey = (USAGE_PERIODS as readonly string[]).includes(raw ?? '') ? (raw as UsagePeriodKey) : '7d';
  const today = startOfDay(now);
  if (key === 'today') {
    return {
      key,
      id: key,
      since: new Date(today).toISOString(),
      until: null,
      ms: Math.max(MINUTE, now - today),
      by: 'hour',
      label: 'today',
      from: dayKey(today),
      to: dayKey(today),
    };
  }
  if (key === 'custom') {
    const c = customDays(params.get('from'), params.get('to'), now);
    const until = Math.min(now, nextDay(c.to));
    const sameYear = new Date(c.from).getFullYear() === new Date(now).getFullYear();
    return {
      key,
      id: `custom ${dayKey(c.from)} ${dayKey(c.to)}`,
      since: new Date(c.from).toISOString(),
      until: new Date(until).toISOString(),
      ms: until - c.from,
      by: until - c.from <= 2 * DAY ? 'hour' : 'day',
      label:
        dayKey(c.from) === dayKey(c.to)
          ? shortDay(c.from, !sameYear)
          : `${shortDay(c.from, !sameYear)} – ${shortDay(c.to, !sameYear)}`,
      from: dayKey(c.from),
      to: dayKey(c.to),
    };
  }
  const ms = PRESET_MS[key];
  return {
    key,
    id: key,
    since: new Date(now - ms).toISOString(),
    until: null,
    ms,
    by: key === '24h' ? 'hour' : 'day',
    label: PERIOD_LABEL[key].toLowerCase(),
    from: dayKey(now - ms),
    to: dayKey(now),
  };
}

/**
 * The custom days, made sane: a missing or broken day falls back to the last 7 days, a reversed pair is swapped,
 * the future is cut at today and the length at {@link MAX_CUSTOM_DAYS}.
 */
export function customDays(from: string | null, to: string | null, now: number): { from: number; to: number } {
  const today = startOfDay(now);
  let t = parseDay(to);
  let f = parseDay(from);
  if (!Number.isFinite(t)) t = today;
  if (!Number.isFinite(f)) f = startOfDay(t - 6 * DAY + HOUR);
  if (f > t) [f, t] = [t, f];
  t = Math.min(t, today);
  f = Math.min(f, t);
  const earliest = startOfDay(t - (MAX_CUSTOM_DAYS - 1) * DAY + HOUR);
  return { from: Math.max(f, earliest), to: t };
}

/** The period of the same length right before it (always closed). */
export function previousOf(p: Pick<UsagePeriod, 'since' | 'ms'> & { id?: string }): UsageWindow & { until: string } {
  const start = Date.parse(p.since);
  return {
    since: new Date(start - p.ms).toISOString(),
    until: p.since,
    ...(p.id ? { id: `before ${p.id}` } : {}),
  };
}

/** "the previous 7 days", "the same hours yesterday", "the previous 20 days", "the previous hour". */
export function previousLabel(p: Pick<UsagePeriod, 'key' | 'ms'>): string {
  if (p.key === 'today') return 'the same hours yesterday';
  if (p.ms >= DAY && p.ms % DAY === 0) {
    const d = p.ms / DAY;
    return d === 1 ? 'the previous 24 hours' : `the previous ${d} days`;
  }
  const h = Math.round(p.ms / HOUR);
  if (h >= 48) return `the previous ${Math.round(p.ms / DAY)} days`;
  // Early in a custom day the period is an hour or two long: singular for one (VM-1242).
  return h <= 1 ? 'the previous hour' : `the previous ${h} hours`;
}

/** Relative change from `prev` to `cur`: null when both are 0, Infinity when only the previous one is. */
export function change(cur: number, prev: number): number | null {
  if (prev === 0) return cur === 0 ? null : Infinity;
  return (cur - prev) / Math.abs(prev);
}

/** `+12%`, `−5%`, `±0%`, `new`; null when there is nothing to compare. */
export function changeLabel(cur: number, prev: number): string | null {
  const c = change(cur, prev);
  if (c === null) return null;
  if (c === Infinity) return 'new';
  const pct = Math.round(c * 100);
  if (pct === 0) return '±0%';
  const n = Math.abs(pct) >= 1000 ? `${Math.round(Math.abs(pct) / 100) / 10}k` : String(Math.abs(pct));
  return `${pct > 0 ? '+' : '−'}${n}%`;
}

/**
 * Whether the previous period has anything to compare with (VM-2777). Without usage in it every change would read
 * "new": the page says so once at its top and shows no changes.
 */
export const ComparableContext = createContext(true);
export const useComparable = () => useContext(ComparableContext);

/**
 * The change vs the previous period: an arrow, the percent and — when `good` says which way is better — green or
 * red; "new" is neither. The previous value is in the tooltip. Nothing while the previous period is loading or when it
 * has no data at all.
 */
export function Delta({
  cur,
  prev,
  format,
  good,
  vs,
}: {
  cur: number | null | undefined;
  prev: number | null | undefined;
  format: (n: number) => string;
  /** Which way is better (cost down, tasks done up); none = neutral. */
  good?: 'up' | 'down';
  /** "the previous 7 days". */
  vs: string;
}) {
  const comparable = useComparable();
  if (!comparable || cur === null || cur === undefined || prev === null || prev === undefined) return null;
  const label = changeLabel(cur, prev);
  const title = `${format(prev)} in ${vs}`;
  if (label === null)
    return (
      <span className="font-mono text-[12px] font-normal whitespace-nowrap text-tx3" title={title} data-delta="">
        ±0
      </span>
    );
  const up = cur > prev;
  const flat = cur === prev || label === '±0%';
  const fresh = label === 'new';
  const tone = flat || fresh || !good ? 'tx3' : (good === 'up') === up ? 'green' : 'red';
  return (
    <span
      className="font-mono text-[12px] font-normal whitespace-nowrap"
      style={{ color: toneVar(tone) }}
      title={title}
      aria-label={`${fresh ? 'new' : flat ? 'unchanged' : `${up ? 'up' : 'down'} ${label.slice(1)}`} vs ${vs} (${format(prev)})`}
      data-delta=""
    >
      {fresh || flat ? label : `${up ? '▲' : '▼'} ${label.slice(1)}`}
    </span>
  );
}

/** A period as the queries take it: a start and an end (null = now). */
export interface UsageWindow {
  since: string;
  until: string | null;
  /** The same for every window of one period: 7 days starts a minute later each minute but stays "7d" (VM-2701). */
  id?: string;
}

/**
 * Query options that keep the numbers on screen when only the clock moved the window (VM-2701): its `since` is part of
 * the query key, so every minute is a new query. It starts with the newest numbers of the same window, already stale:
 * they are asked for again at once and stay when that fails (VM-2910; `placeholderData` would go with the error).
 * `rest` is what else the query asks for: another period, project or grouping does not get them.
 */
export function movingWindow<T>(client: QueryClient, win: Pick<UsageWindow, 'id'>, ...rest: unknown[]) {
  const usageWindow = win.id ? JSON.stringify([win.id, ...rest]) : null;
  return {
    meta: { usageWindow },
    initialData: (): T | undefined => {
      if (usageWindow === null) return undefined;
      const same = client
        .getQueryCache()
        .findAll({ predicate: (q) => q.meta?.['usageWindow'] === usageWindow && q.state.data !== undefined });
      return same.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0]?.state.data as T | undefined;
    },
    initialDataUpdatedAt: 0,
  };
}

/** `since` and — when closed — `until` for a query. */
export function windowQuery(w: UsageWindow): { since: string; until?: string } {
  return w.until ? { since: w.since, until: w.until } : { since: w.since };
}

/** The query of the history sections (accounts, nodes): their preset range, else the period's days. */
export function historyQuery(
  p: Pick<UsagePeriod, 'key' | 'since' | 'until'>,
): { range: '24h' | '7d' | '30d' } | { since: string; until?: string } {
  return p.key === '24h' || p.key === '7d' || p.key === '30d' ? { range: p.key } : windowQuery(p);
}

/** Days of the period for file names: `2026-12-01-2026-12-07`, or one day. */
export function periodSlug(p: Pick<UsagePeriod, 'from' | 'to'>): string {
  return p.from === p.to ? p.from : `${p.from}-${p.to}`;
}
