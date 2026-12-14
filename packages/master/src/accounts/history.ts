/**
 * Account limit history and the Usage page's account section (task VM-1008, SPEC §17.8): every 5 minutes the
 * provider-reported use of each account's 5 h and weekly windows and whether it is at its limit go into 15-minute
 * buckets (`account_samples`, kept 30 days); `GET /usage/accounts` reports each account now — use, resets, plan,
 * capacity (VM-969) and when it runs out at the current pace — with that history.
 */
import {
  accountLimitedUntil,
  currentUsageWindow,
  limitForecast,
  providerWindowOf,
  shownProviderWindow,
  windowCapacity,
  windowUtilization,
  type Account,
  type AccountUsage,
  type AccountUsageQuery,
  type AccountUsageRange,
  type AccountUsageReport,
  type AccountUsageSample,
  type AccountWindowOutlook,
  type UsageWindowKey,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { AccountSampleRow } from '../db/repositories/account-samples.js';
import { LIMIT_WAIT_LOOKBACK_MS, limitedRuns, type LimitedRunRow, type LimitWaitRow } from '../runs/limited-runs.js';
import { historyWindow } from '../usage/period.js';

export const ACCOUNT_SAMPLE_MS = 5 * 60_000;
export const ACCOUNT_BUCKET_MS = 15 * 60_000;
export const ACCOUNT_HISTORY_KEEP_MS = 30 * 24 * 3_600_000;
const HOUR = 3_600_000;
const RANGES: Record<AccountUsageRange, { span: number; step: number }> = {
  '24h': { span: 24 * HOUR, step: ACCOUNT_BUCKET_MS },
  '7d': { span: 7 * 24 * HOUR, step: HOUR },
  '30d': { span: 30 * 24 * HOUR, step: 4 * HOUR },
};
const KEYS: readonly UsageWindowKey[] = ['five_hour', 'weekly'];

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;

/** The work an account may get (VM-1808; AccountService `outlookInputs`). */
export interface OutlookInputs {
  in_flight_usd: number;
  queue_usd: number | null;
  queue_tasks: number;
  run_usd: number | null;
}

export interface AccountHistoryOptions {
  repos: Pick<Repositories, 'accounts' | 'accountSamples'> & Partial<Pick<Repositories, 'cycleStats'>>;
  /** Runs in flight and the ready queue per account (VM-1808); without it windows carry no outlook. */
  outlook?: (account: Account) => OutlookInputs | undefined;
  now?: () => number;
  everyMs?: number;
  onError?: (err: unknown) => void;
}

export class AccountHistory {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private lastPurge = 0;

  constructor(private readonly opts: AccountHistoryOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.opts.everyMs ?? ACCOUNT_SAMPLE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One sample of every account; once an hour the buckets past 30 days go. */
  tick(): void {
    try {
      const now = this.now();
      const at = new Date(floorTo(now, ACCOUNT_BUCKET_MS)).toISOString();
      const minutes = Math.round((this.opts.everyMs ?? ACCOUNT_SAMPLE_MS) / 60_000);
      for (const a of this.opts.repos.accounts.list() as Account[]) {
        this.opts.repos.accountSamples.add(a.id, at, {
          five_hour: windowUtilization(a.provider_limits, 'five_hour', now),
          weekly: windowUtilization(a.provider_limits, 'weekly', now),
          limited_min: accountLimitedUntil(a, now) ? minutes : 0,
        });
      }
      if (now - this.lastPurge >= HOUR) {
        this.lastPurge = now;
        this.opts.repos.accountSamples.purge(new Date(now - ACCOUNT_HISTORY_KEEP_MS).toISOString());
      }
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  /** The outlook inputs of a subscription account; never fails the report. */
  private outlookOf(a: Account): OutlookInputs | undefined {
    if (a.kind !== 'subscription' || !this.opts.outlook) return undefined;
    try {
      return this.opts.outlook(a);
    } catch (err) {
      this.opts.onError?.(err);
      return undefined;
    }
  }

  /** Ended work runs and limit waits of every project in the period (VM-1811); undefined without the read side. */
  private limitedRows(since: string, until: string): { runs: LimitedRunRow[]; waits: LimitWaitRow[] } | undefined {
    const repo = this.opts.repos.cycleStats;
    if (!repo) return undefined;
    const from = new Date(Date.parse(since) - LIMIT_WAIT_LOOKBACK_MS).toISOString();
    return { runs: repo.limitedRunRows(null, since, until), waits: repo.limitWaitRows(null, from, until) };
  }

  /** `GET /usage/accounts`. */
  report(query: AccountUsageQuery = {}): AccountUsageReport {
    const now = this.now();
    // A preset range back from now, or a custom period (VM-1012); the accounts' state stays the one of now.
    const { range, sinceMs, untilMs, step } = historyWindow(query, RANGES, '7d', now);
    const since = new Date(sinceMs).toISOString();
    const until = new Date(untilMs).toISOString();
    const rows = new Map<string, AccountSampleRow[]>();
    for (const r of this.opts.repos.accountSamples.list(since)) {
      if (r.at >= until) continue;
      const list = rows.get(r.account_id) ?? [];
      list.push(r);
      rows.set(r.account_id, list);
    }
    const limited = this.limitedRows(since, until);
    const accounts = (this.opts.repos.accounts.list() as Account[])
      .slice()
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.priority - b.priority || a.name.localeCompare(b.name))
      .map((a) => ({
        ...accountUsage(a, rows.get(a.id) ?? [], step, now, this.outlookOf(a)),
        ...(limited
          ? {
              limited_runs: limitedRuns(
                { since, until },
                {
                  runs: limited.runs.filter((r) => r.account_id === a.id),
                  waits: limited.waits.filter((w) => w.account_id === a.id),
                },
                now,
                false,
              ),
            }
          : {}),
      }));
    return { range, since, until, step_s: step / 1000, accounts };
  }
}

/** The history in `step` buckets: the highest use of each window, the limited minutes summed. */
export function rollUp(rows: readonly AccountSampleRow[], step: number): AccountUsageSample[] {
  const out = new Map<number, AccountUsageSample>();
  const hi = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
  for (const r of rows) {
    const at = floorTo(Date.parse(r.at), step);
    const cur = out.get(at);
    if (!cur) {
      out.set(at, {
        at: new Date(at).toISOString(),
        five_hour: r.five_hour,
        weekly: r.weekly,
        limited_min: r.limited_min,
      });
    } else {
      cur.five_hour = hi(cur.five_hour, r.five_hour);
      cur.weekly = hi(cur.weekly, r.weekly);
      cur.limited_min += r.limited_min;
    }
  }
  return [...out.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/** One account now and its history (VM-1008). */
export function accountUsage(
  a: Account,
  rows: readonly AccountSampleRow[],
  step: number,
  now: number,
  inputs?: OutlookInputs,
): AccountUsage {
  const history = rollUp(rows, step);
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    kind: a.kind,
    color: a.color,
    state: a.state,
    enabled: a.enabled,
    plan: a.plan ?? null,
    plan_source: a.plan_source ?? null,
    limited_until: accountLimitedUntil(a, now),
    limits_at: a.provider_limits?.updated_at ?? null,
    windows: KEYS.map((key) => {
      const w = providerWindowOf(a.provider_limits, key);
      const resets = w?.resets_at && Date.parse(w.resets_at) > now ? w.resets_at : null;
      // Past its reported reset the new window's share is unknown (VM-1984), not 0 % and never the old figure.
      const utilization = shownProviderWindow(w, now)?.utilization ?? null;
      const capacity = windowCapacity(a, key, now);
      return {
        key,
        utilization,
        resets_at: resets,
        status: resets ? (w?.status ?? null) : null,
        // The current window's cost: an elapsed one reads 0 like on the Accounts page (VM-1282).
        used_usd: currentUsageWindow(a, key, now).cost_usd,
        capacity_usd: capacity,
        forecast: limitForecast(a.provider_limits, key, now),
        ...(inputs ? { outlook: windowOutlook(capacity, utilization, inputs) } : {}),
      };
    }),
    history,
    limited_min: history.reduce((n, s) => n + s.limited_min, 0),
  };
}

/**
 * A window's room against the work in flight and waiting (VM-1808): null without a capacity estimate or a reported
 * utilization. The queue fits when the room left after the runs in flight holds its expected cost.
 */
export function windowOutlook(
  capacity: number | null,
  utilization: number | null,
  i: OutlookInputs,
): AccountWindowOutlook | null {
  if (capacity === null || utilization === null) return null;
  const room = Math.max(0, capacity * (1 - Math.min(1, utilization)) - i.in_flight_usd);
  const cents = (x: number) => Math.round(x * 100) / 100;
  return {
    room_usd: cents(room),
    in_flight_usd: cents(i.in_flight_usd),
    queue_usd: i.queue_usd === null ? null : cents(i.queue_usd),
    queue_tasks: i.queue_tasks,
    runs_left: i.run_usd ? Math.floor(room / i.run_usd) : null,
    queue_fits: i.queue_usd === null ? null : room >= i.queue_usd,
  };
}
