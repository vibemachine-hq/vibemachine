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
  windowCapacity,
  windowUtilization,
  type Account,
  type AccountUsage,
  type AccountUsageQuery,
  type AccountUsageRange,
  type AccountUsageReport,
  type AccountUsageSample,
  type UsageWindowKey,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { AccountSampleRow } from '../db/repositories/account-samples.js';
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

export interface AccountHistoryOptions {
  repos: Pick<Repositories, 'accounts' | 'accountSamples'>;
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
    const accounts = (this.opts.repos.accounts.list() as Account[])
      .slice()
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.priority - b.priority || a.name.localeCompare(b.name))
      .map((a) => accountUsage(a, rows.get(a.id) ?? [], step, now));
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
export function accountUsage(a: Account, rows: readonly AccountSampleRow[], step: number, now: number): AccountUsage {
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
      return {
        key,
        utilization: windowUtilization(a.provider_limits, key, now),
        resets_at: resets,
        status: resets ? (w?.status ?? null) : null,
        // The current window's cost: an elapsed one reads 0 like on the Accounts page (VM-1282).
        used_usd: currentUsageWindow(a, key, now).cost_usd,
        capacity_usd: windowCapacity(a, key, now),
        forecast: limitForecast(a.provider_limits, key, now),
      };
    }),
    history,
    limited_min: history.reduce((n, s) => n + s.limited_min, 0),
  };
}
