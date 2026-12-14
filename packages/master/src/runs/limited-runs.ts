/**
 * Limited runs (task VM-1811, part of VM-1759): work runs that ended `limited` and the time kept sessions (VM-1677)
 * waited on a usage limit over a period, per UTC day and per account — the measure "fewer limited runs" of limit
 * pacing is judged by. Computed from stored runs and `run.idle` / `run.limit_resumed` events; no table of its own.
 */
import type { LimitedRuns } from '@vibem/shared';

const DAY_MS = 86_400_000;
/** How far before the period a wait's start is looked for: a kept session ends at the latest after 36 h (VM-1677). */
export const LIMIT_WAIT_LOOKBACK_MS = 3 * DAY_MS;

/** A work run that ended in the period. */
export interface LimitedRunRow {
  account_id: string | null;
  status: string;
  ended_at: string;
}

/** A kept session's wait on a limit: from its `run.idle` to its `run.limit_resumed`, else its end, else ongoing. */
export interface LimitWaitRow {
  account_id: string | null;
  idle_at: string;
  resumed_at: string | null;
  ended_at: string | null;
}

interface Counts {
  ended: number;
  limited: number;
  waited_minutes: number;
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The measure over `[since, until)`. A wait still going on counts up to `min(now, until)`; waits are clipped to the
 * period and split over the days they cover. `perAccount` false leaves `by_account` out (a per-account report).
 */
export function limitedRuns(
  period: { since: string; until: string },
  rows: { runs: readonly LimitedRunRow[]; waits: readonly LimitWaitRow[] },
  now: number,
  perAccount = true,
): LimitedRuns {
  const since = Date.parse(period.since);
  const until = Date.parse(period.until);
  const days = Math.max((until - since) / DAY_MS, 1 / 24);
  const byDay = new Map<string | null, Counts>();
  const byAccount = new Map<string | null, Counts>();
  const zero = (): Counts => ({ ended: 0, limited: 0, waited_minutes: 0 });
  for (let d = Math.floor(since / DAY_MS) * DAY_MS; d < until; d += DAY_MS) byDay.set(dayOf(d), zero());
  const bump = (map: Map<string | null, Counts>, key: string | null, add: Partial<Counts>) => {
    const c = map.get(key) ?? zero();
    c.ended += add.ended ?? 0;
    c.limited += add.limited ?? 0;
    c.waited_minutes += add.waited_minutes ?? 0;
    map.set(key, c);
  };
  const total = zero();
  for (const r of rows.runs) {
    const at = Date.parse(r.ended_at);
    if (!(at >= since && at < until)) continue;
    const add = { ended: 1, limited: r.status === 'limited' ? 1 : 0 };
    total.ended += add.ended;
    total.limited += add.limited;
    bump(byDay, dayOf(at), add);
    bump(byAccount, r.account_id, add);
  }
  let waits = 0;
  const end = Math.min(now, until);
  for (const w of rows.waits) {
    const from = Math.max(Date.parse(w.idle_at), since);
    const stop = w.resumed_at ?? w.ended_at;
    const to = Math.min(stop ? Date.parse(stop) : end, end);
    if (!(to > from)) continue;
    waits++;
    const minutes = (to - from) / 60_000;
    total.waited_minutes += minutes;
    bump(byAccount, w.account_id, { waited_minutes: minutes });
    // Split over the UTC days it covers.
    for (let t = from; t < to;) {
      const next = Math.min((Math.floor(t / DAY_MS) + 1) * DAY_MS, to);
      bump(byDay, dayOf(t), { waited_minutes: (next - t) / 60_000 });
      t = next;
    }
  }
  const rounded = (c: Counts): Counts => ({ ...c, waited_minutes: round(c.waited_minutes) });
  return {
    ...rounded(total),
    rate: total.ended ? round(total.limited / total.ended, 3) : null,
    per_day: round(total.limited / days, 2),
    per_week: round((total.limited * 7) / days, 1),
    waits,
    waited_minutes_per_day: round(total.waited_minutes / days),
    waited_minutes_per_week: round((total.waited_minutes * 7) / days),
    by_day: [...byDay.entries()]
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
      .map(([day, c]) => ({ day: day as string, ...rounded(c) })),
    ...(perAccount
      ? {
          by_account: [...byAccount.entries()]
            .sort(
              ([a, x], [b, y]) =>
                y.limited - x.limited || y.waited_minutes - x.waited_minutes || String(a).localeCompare(String(b)),
            )
            .map(([account_id, c]) => ({ account_id, ...rounded(c) })),
        }
      : {}),
  };
}
