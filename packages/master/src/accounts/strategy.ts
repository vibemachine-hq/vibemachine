import type { Account, Config, ProviderLimitWindow, UsageWindow } from '@vibem/shared';

/**
 * Account strategy (VM-968, part of VM-946; SPEC §9 "Account strategy"): how a run picks among the usable accounts of
 * its pool. `order` = the first usable account in pool order (before VM-946); `balanced` = the lowest expected
 * utilization after the run; `pace` = the account furthest below its weekly pace, accounts whose 5-hour window is
 * above {@link PACE_FIVE_HOUR_MAX} last while another has room.
 */
export type AccountStrategy = Config['limits']['account_strategy'];

/** `pace`: an account whose 5-hour window is at or above this share goes after the others that have room. */
export const PACE_FIVE_HOUR_MAX = 0.8;
/** Below this provider utilization our usage is too small a sample to estimate the window's capacity. */
export const CAPACITY_MIN_UTILIZATION = 0.1;
/** Scores are compared at this precision: smaller differences are ties and keep the pool order (no ping-pong). */
const SCORE_STEP = 0.01;

const FIVE_HOUR_MS = 5 * 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;

/** One provider window of an account as the strategy sees it. */
export interface WindowView {
  /** Used share 0–1 now (0 when the reported window has reset since the report); null = never reported. */
  utilization: number | null;
  /** Estimated cost (USD) the whole window holds: our usage in it / the provider's utilization; null = unknown. */
  capacity_usd: number | null;
  /** The run's expected share of the window (expected cost / capacity); 0 when either is unknown. */
  share: number;
  resets_at: string | null;
}

/** Why one candidate ranked where it did (run details, `vibem run show`). */
export interface AccountScore {
  name: string;
  /** Lower is better; null = not scored (API-key accounts, `order`). */
  score: number | null;
  five_hour: WindowView;
  weekly: WindowView;
  /** `pace`: the elapsed share of the weekly window (null when its reset is unknown). */
  weekly_elapsed: number | null;
  /** `pace`: the 5-hour window is at or above {@link PACE_FIVE_HOUR_MAX}. */
  hot: boolean;
}

export interface RankResult<A> {
  /** Candidates best first (ties and unscored accounts keep the pool order). */
  ordered: A[];
  scores: AccountScore[];
}

type Scorable = Pick<Account, 'name' | 'kind' | 'provider_limits' | 'usage_windows'>;

const FIVE_HOUR_NAMES = ['five_hour', 'primary'];
const WEEKLY_NAMES = ['seven_day', 'secondary'];

function providerWindow(a: Scorable, names: readonly string[]): ProviderLimitWindow | undefined {
  return a.provider_limits?.windows.find((w) => names.includes(w.name));
}

/**
 * The strategy's view of one window: the provider's utilization (a reset in the past means the window restarted since
 * the report: 0), our usage in it and the capacity estimate from both.
 */
function windowView(
  w: ProviderLimitWindow | undefined,
  ours: UsageWindow | undefined,
  spanMs: number,
  now: number,
  expectedCost: number | null,
): WindowView {
  if (!w) return { utilization: null, capacity_usd: null, share: 0, resets_at: null };
  const reset = w.resets_at ? Date.parse(w.resets_at) : NaN;
  const restarted = Number.isFinite(reset) && reset <= now;
  const utilization = restarted ? 0 : Math.min(1, Math.max(0, w.utilization));
  // Our count must lie in the provider's window: it started at most one span before the reset (VM-969 aligns them).
  const inWindow =
    !!ours?.window_start && (!Number.isFinite(reset) || Date.parse(ours.window_start) >= reset - spanMs - 60_000);
  const capacity =
    !restarted && inWindow && utilization >= CAPACITY_MIN_UTILIZATION && ours!.cost_usd > 0
      ? ours!.cost_usd / utilization
      : null;
  return {
    utilization,
    capacity_usd: capacity,
    share: capacity && expectedCost ? expectedCost / capacity : 0,
    resets_at: restarted ? null : w.resets_at,
  };
}

/** Median of the known values, null when none. */
function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const step = (x: number) => Math.round(x / SCORE_STEP);

/**
 * Ranks the usable accounts of a run's pool (given in pool order) by `strategy`. Subscription accounts are scored from
 * the provider's 5-hour and weekly utilization; a run's expected cost (`expectedCostUsd`, the median of recent runs of
 * the project and mode) counts as a bigger step on an account with a smaller window capacity, so balancing the
 * utilization *percentages* gives a bigger plan proportionally more work. An account without a capacity estimate
 * borrows the median capacity of the others. API-key accounts (pay per token, no windows) are not scored and follow
 * the scored ones. Ties keep the pool order.
 */
export function rankAccounts<A extends Scorable>(
  accounts: readonly A[],
  strategy: AccountStrategy,
  now: number,
  expectedCostUsd: number | null,
): RankResult<A> {
  const views = accounts.map((a) => ({
    a,
    five: windowView(
      providerWindow(a, FIVE_HOUR_NAMES),
      a.usage_windows?.five_hour,
      FIVE_HOUR_MS,
      now,
      expectedCostUsd,
    ),
    week: windowView(providerWindow(a, WEEKLY_NAMES), a.usage_windows?.weekly, WEEK_MS, now, expectedCostUsd),
  }));
  // Accounts without an estimate borrow the median capacity of the others (a fresh account of the same plan).
  for (const key of ['five', 'week'] as const) {
    const common = median(views.map((v) => v[key].capacity_usd).filter((c): c is number => c !== null));
    for (const v of views) {
      if (v[key].capacity_usd === null && common && expectedCostUsd) v[key].share = expectedCostUsd / common;
    }
  }
  const scored = views.map((v, i) => {
    const subscription = v.a.kind === 'subscription';
    const u5 = v.five.utilization ?? 0;
    const u7 = v.week.utilization ?? 0;
    const reset = v.week.resets_at ? Date.parse(v.week.resets_at) : NaN;
    const elapsed = Number.isFinite(reset) ? Math.min(1, Math.max(0, 1 - (reset - now) / WEEK_MS)) : null;
    const hot = u5 >= PACE_FIVE_HOUR_MAX;
    let score: number | null = null;
    if (subscription && strategy === 'balanced') score = Math.max(u5 + v.five.share, u7 + v.week.share);
    // Pace: how far the weekly use is ahead of the elapsed share of the week (negative = below pace).
    if (subscription && strategy === 'pace') score = u7 + v.week.share - (elapsed ?? 0);
    const round = (x: number) => Math.round(x * 1000) / 1000;
    const view = (w: WindowView): WindowView => ({
      ...w,
      share: round(w.share),
      capacity_usd: w.capacity_usd === null ? null : Math.round(w.capacity_usd * 100) / 100,
    });
    return {
      a: v.a,
      i,
      hot: subscription && strategy === 'pace' && hot,
      info: {
        name: v.a.name,
        score: score === null ? null : round(score),
        five_hour: view(v.five),
        weekly: view(v.week),
        weekly_elapsed: elapsed === null ? null : round(elapsed),
        hot,
      } satisfies AccountScore,
    };
  });
  if (strategy === 'order') return { ordered: [...accounts], scores: scored.map((s) => s.info) };
  const sorted = [...scored].sort((x, y) => {
    const xs = x.info.score;
    const ys = y.info.score;
    if ((xs === null) !== (ys === null)) return xs === null ? 1 : -1;
    // Pace: a hot 5-hour window goes last while another has room (both hot: by pace like the others).
    if (x.hot !== y.hot) return x.hot ? 1 : -1;
    if (xs !== null && ys !== null && step(xs) !== step(ys)) return step(xs) - step(ys);
    return x.i - y.i;
  });
  return { ordered: sorted.map((s) => s.a), scores: sorted.map((s) => s.info) };
}

const pct = (x: number | null) => (x === null ? '?' : `${Math.round(x * 100)}%`);

/**
 * One line for run details: the strategy, the chosen account and every candidate's score, e.g.
 * `balanced: claude-b 0.35 (5h 3% +2%, 7d 34% +1%) · claude-a 0.62 (5h 60% +2%, 7d 6%); run ≈ $1.20`.
 */
export function explainChoice(
  strategy: AccountStrategy,
  scores: readonly AccountScore[],
  expectedCostUsd: number | null,
): string {
  if (strategy === 'order') return 'order: first usable account in the account order';
  const part = (s: AccountScore) => {
    const w = (label: string, v: WindowView) =>
      `${label} ${pct(v.utilization)}${v.share >= 0.005 ? ` +${pct(v.share)}` : ''}`;
    if (s.score === null) return `${s.name} (API key, after subscriptions)`;
    const pace = strategy === 'pace' ? `, week ${pct(s.weekly_elapsed)} elapsed${s.hot ? ', 5h hot' : ''}` : '';
    return `${s.name} ${s.score.toFixed(2)} (${w('5h', s.five_hour)}, ${w('7d', s.weekly)}${pace})`;
  };
  const cost = expectedCostUsd ? `; run ≈ $${expectedCostUsd.toFixed(2)}` : '';
  return `${strategy}: ${scores.map(part).join(' · ')}${cost}`.slice(0, 600);
}
