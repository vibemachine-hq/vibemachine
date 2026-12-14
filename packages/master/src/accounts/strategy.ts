import { planRatio, providerWindowOf, windowCapacity, type Account, type UsageWindowKey } from '@vibem/shared';

/**
 * Account ranking (VM-968, part of VM-946; SPEC §9 "Account choice"): how usable accounts of one priority compare
 * (VM-1728: the setting `limits.account_strategy` is gone, account selection uses `balanced` among the accounts of the
 * best priority). `order` = pool order (the room check); `balanced` = the lowest expected utilization after the run;
 * `pace` = the account furthest below its weekly pace, accounts whose 5-hour window is above
 * {@link PACE_FIVE_HOUR_MAX} last while another has room.
 */
export type AccountStrategy = 'order' | 'balanced' | 'pace';

/** `pace`: an account whose 5-hour window is at or above this share goes after the others that have room. */
export const PACE_FIVE_HOUR_MAX = 0.8;
/** Scores are compared at this precision: smaller differences are ties and keep the pool order (no ping-pong). */
const SCORE_STEP = 0.01;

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
  /**
   * The measured estimate that was set aside as implausible (VM-1163): below 1/{@link CAPACITY_PLAUSIBLE_FACTOR} of what
   * the account's peers (same provider, per plan unit) or its plan's nominal capacity say; `capacity_usd` is then that
   * reference. Absent when the estimate was used.
   */
  discarded_usd?: number;
  /** Where the reference came from: `peers` (same-provider accounts of the pool) or `plan` (nominal capacity). */
  discarded_for?: 'peers' | 'plan';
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

type Scorable = Pick<Account, 'name' | 'kind' | 'provider_limits' | 'usage_windows'> &
  Partial<Pick<Account, 'provider' | 'plan'>>;

/**
 * What a base plan (ratio 1: Claude Pro, ChatGPT Plus) is assumed to hold per window before anything is measured
 * (VM-970): a rough figure that only matters relative to other plans (Max 5x holds 5 times as much), replaced by the
 * measured capacity ({@link windowCapacity}) once the provider's share reaches 10 %.
 */
export const NOMINAL_BASE_CAPACITY_USD: Record<'five' | 'week', number> = { five: 10, week: 100 };

/**
 * The strategy's view of one window: the provider's utilization (a reset in the past means the window restarted since
 * the report: 0) and the capacity estimate ({@link windowCapacity}, VM-969).
 */
function windowView(a: Scorable, key: UsageWindowKey, now: number, expectedCost: number | null): WindowView {
  const w = providerWindowOf(a.provider_limits, key);
  if (!w) return { utilization: null, capacity_usd: null, share: 0, resets_at: null };
  const reset = w.resets_at ? Date.parse(w.resets_at) : NaN;
  const restarted = Number.isFinite(reset) && reset <= now;
  const utilization = restarted ? 0 : Math.min(1, Math.max(0, w.utilization));
  const capacity = a.usage_windows ? windowCapacity(a, key, now) : null;
  return {
    utilization,
    capacity_usd: capacity,
    share: capacity && expectedCost ? expectedCost / capacity : 0,
    resets_at: restarted ? null : w.resets_at,
  };
}

/**
 * A measured capacity below 1/this of the reference is discarded (VM-1163): our counter lost usage (a wiped window) or
 * usage outside VibeMachine raised the provider's utilization, so the estimate says nothing about the account.
 */
export const CAPACITY_PLAUSIBLE_FACTOR = 5;

const providerOf = (a: Scorable) => a.provider ?? 'claude';

/**
 * What a measured window capacity of `v` is checked against (VM-1163): the median capacity per plan unit of the other
 * measured accounts of the same provider times its plan ratio; without a plan, the median of the others with no plan;
 * without such peers, its plan's nominal capacity. Null when there is nothing to compare with.
 */
function capacityReference(
  v: { a: Scorable },
  peers: readonly { a: Scorable; capacity: number }[],
  key: 'five' | 'week',
): { usd: number; from: 'peers' | 'plan' } | null {
  const ratioOf = (a: Scorable) => planRatio({ provider: providerOf(a), plan: a.plan ?? null });
  const ratio = ratioOf(v.a);
  const same = peers.filter((p) => p.a !== v.a && providerOf(p.a) === providerOf(v.a));
  const peer = ratio
    ? median(same.flatMap((p) => (ratioOf(p.a) ? [(p.capacity / ratioOf(p.a)!) * ratio] : [])))
    : median(same.filter((p) => !p.a.plan).map((p) => p.capacity));
  if (peer) return { usd: peer, from: 'peers' };
  return ratio ? { usd: NOMINAL_BASE_CAPACITY_USD[key] * ratio, from: 'plan' } : null;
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
    five: windowView(a, 'five_hour', now, expectedCostUsd),
    week: windowView(a, 'weekly', now, expectedCostUsd),
  }));
  // Implausibly small estimates (VM-1163): a counter that lost usage, or usage outside VibeMachine, makes a window look
  // tiny and a run a huge step on it, so the account is never picked and the estimate never corrects itself. Below
  // 1/CAPACITY_PLAUSIBLE_FACTOR of the reference (peers per plan unit, else the plan's nominal) it gives way to it.
  for (const key of ['five', 'week'] as const) {
    const measured = views.flatMap((v) =>
      v[key].capacity_usd !== null ? [{ a: v.a, capacity: v[key].capacity_usd! }] : [],
    );
    for (const v of views) {
      const own = v[key].capacity_usd;
      if (own === null) continue;
      const ref = capacityReference(v, measured, key);
      if (!ref || own * CAPACITY_PLAUSIBLE_FACTOR >= ref.usd) continue;
      v[key] = {
        ...v[key],
        capacity_usd: ref.usd,
        share: expectedCostUsd ? expectedCostUsd / ref.usd : 0,
        discarded_usd: own,
        discarded_for: ref.from,
      };
    }
  }
  // Accounts without an estimate (VM-970): with plans known, the measured capacity per plan unit of the others times
  // their own plan ratio, or the nominal base capacity times it when nothing is measured yet — so one run counts as a
  // 5 times smaller step on a Max 5x account than on a Pro one; without a plan, the median capacity of the others.
  for (const key of ['five', 'week'] as const) {
    const measured = views.filter((v) => v[key].capacity_usd !== null && v[key].discarded_usd === undefined);
    const common = median(measured.map((v) => v[key].capacity_usd!));
    const perUnit = median(
      measured.flatMap((v) => {
        const r = planRatio({ provider: v.a.provider ?? 'claude', plan: v.a.plan ?? null });
        return r ? [v[key].capacity_usd! / r] : [];
      }),
    );
    for (const v of views) {
      if (v[key].capacity_usd !== null || !expectedCostUsd) continue;
      const ratio = planRatio({ provider: v.a.provider ?? 'claude', plan: v.a.plan ?? null });
      const capacity = ratio ? (perUnit ?? NOMINAL_BASE_CAPACITY_USD[key]) * ratio : common;
      if (capacity) v[key].share = expectedCostUsd / capacity;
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
    const usd = (x: number) => Math.round(x * 100) / 100;
    const view = (w: WindowView): WindowView => ({
      ...w,
      share: round(w.share),
      capacity_usd: w.capacity_usd === null ? null : usd(w.capacity_usd),
      ...(w.discarded_usd !== undefined ? { discarded_usd: usd(w.discarded_usd) } : {}),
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
const dollars = (x: number) => `$${x < 10 ? x.toFixed(2) : Math.round(x)}`;

/** ` [capacity $5.07 discarded, $1099 of peers]` when the window's estimate was set aside (VM-1163). */
function discarded(v: WindowView): string {
  if (v.discarded_usd === undefined || v.capacity_usd === null) return '';
  const of = v.discarded_for === 'plan' ? 'plan nominal' : 'peers';
  return ` [capacity ${dollars(v.discarded_usd)} discarded, ${dollars(v.capacity_usd)} of ${of}]`;
}

/**
 * One line for run details: the strategy, the chosen account and every candidate's score, e.g.
 * `balanced: claude-b 0.35 (5h 3% +2%, 7d 34% +1%) · claude-a 0.62 (5h 60% +2%, 7d 6%); run ≈ $1.20`.
 */
export function explainChoice(
  strategy: AccountStrategy,
  scores: readonly AccountScore[],
  expectedCostUsd: number | null,
): string {
  if (strategy === 'order') return 'order: first usable account by priority';
  const part = (s: AccountScore) => {
    const w = (label: string, v: WindowView) =>
      `${label} ${pct(v.utilization)}${v.share >= 0.005 ? ` +${pct(v.share)}` : ''}${discarded(v)}`;
    if (s.score === null) return `${s.name} (API key, after subscriptions)`;
    const pace = strategy === 'pace' ? `, week ${pct(s.weekly_elapsed)} elapsed${s.hot ? ', 5h hot' : ''}` : '';
    return `${s.name} ${s.score.toFixed(2)} (${w('5h', s.five_hour)}, ${w('7d', s.weekly)}${pace})`;
  };
  const cost = expectedCostUsd ? `; run ≈ $${expectedCostUsd.toFixed(2)}` : '';
  return `${strategy}: ${scores.map(part).join(' · ')}${cost}`.slice(0, 800);
}

/** What an account's provider windows still hold (VM-1191): the tighter of the 5-hour and weekly windows. */
export interface AccountHeadroom {
  /** Estimated USD left in the tighter window: capacity × (1 − utilization). */
  usd: number;
  window: '5-hour' | 'weekly';
  utilization: number;
  capacity_usd: number;
  /** Where the capacity came from: measured, or the plan's nominal figure (nothing measured yet). */
  capacity_from: 'measured' | 'plan';
}

/**
 * The account's headroom (VM-1191, an agent step's check before its run): per window the capacity estimate
 * ({@link windowCapacity}; the plan's nominal capacity when nothing is measured or the measurement is below
 * 1/{@link CAPACITY_PLAUSIBLE_FACTOR} of it) times what is not used yet; the smaller one. Null when
 * nothing bounds it or nothing is known: an API-key account (pay per token) or a window never reported.
 */
export function accountHeadroom(a: Scorable, now: number): AccountHeadroom | null {
  if (a.kind !== 'subscription') return null;
  let best: AccountHeadroom | null = null;
  for (const [key, short, label] of [
    ['five_hour', 'five', '5-hour'],
    ['weekly', 'week', 'weekly'],
  ] as const) {
    const v = windowView(a, key, now, null);
    if (v.utilization === null) continue;
    const ratio = planRatio({ provider: providerOf(a), plan: a.plan ?? null });
    const nominal = ratio ? NOMINAL_BASE_CAPACITY_USD[short] * ratio : null;
    // An implausibly small measurement gives way to the plan's figure, as in the ranking (VM-1163).
    const measured =
      v.capacity_usd !== null && (nominal === null || v.capacity_usd * CAPACITY_PLAUSIBLE_FACTOR >= nominal)
        ? v.capacity_usd
        : null;
    const capacity = measured ?? nominal;
    if (capacity === null) continue;
    const usd = capacity * (1 - v.utilization);
    if (!best || usd < best.usd) {
      best = {
        usd,
        window: label,
        utilization: v.utilization,
        capacity_usd: capacity,
        capacity_from: measured !== null ? 'measured' : 'plan',
      };
    }
  }
  return best;
}
