// Account strategy (VM-968, VM-946): balanced / pace ranking from provider utilization and capacity estimates.
import type { Account, UsageWindow } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { accountHeadroom, explainChoice, PACE_FIVE_HOUR_MAX, rankAccounts } from './strategy.js';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();

type Fake = Pick<Account, 'name' | 'kind' | 'provider_limits' | 'usage_windows'>;

const usage = (cost: number, start: number | null): UsageWindow => ({
  window_start: start === null ? null : iso(start),
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  runs: 0,
});

/** An account with provider utilization u5/u7 (resets in 2 h / `weekResetH` h) and our cost in each window. */
function acct(
  name: string,
  u5: number | null,
  u7: number | null,
  opts: { cost5?: number; cost7?: number; weekResetH?: number; kind?: Account['kind'] } = {},
): Fake {
  const reset5 = NOW + 2 * H;
  const reset7 = NOW + (opts.weekResetH ?? 72) * H;
  const windows = [
    ...(u5 === null
      ? []
      : [{ name: 'five_hour', utilization: u5, resets_at: iso(reset5), status: null, window_minutes: null }]),
    ...(u7 === null
      ? []
      : [{ name: 'seven_day', utilization: u7, resets_at: iso(reset7), status: null, window_minutes: null }]),
  ];
  return {
    name,
    kind: opts.kind ?? 'subscription',
    provider_limits: windows.length ? { windows, updated_at: iso(NOW) } : null,
    usage_windows: {
      five_hour: usage(opts.cost5 ?? 0, reset5 - 5 * H),
      weekly: usage(opts.cost7 ?? 0, reset7 - 168 * H),
    },
  };
}

const names = (xs: readonly Fake[]) => xs.map((x) => x.name);

describe('rankAccounts: order', () => {
  it('keeps the pool order', () => {
    const r = rankAccounts([acct('a', 0.9, 0.9), acct('b', 0, 0)], 'order', NOW, 1);
    expect(names(r.ordered)).toEqual(['a', 'b']);
    expect(explainChoice('order', r.scores, 1)).toMatch(/^order:/);
  });
});

describe('rankAccounts: balanced', () => {
  it('picks the lowest max(5h, 7d) utilization — the owner example of 2026-12-06', () => {
    // claude-trofa 5h 0.60 / 7d 0.06; claude-bio 5h 0.03 / 7d 0.34 → bio (0.34) before trofa (0.60).
    const r = rankAccounts([acct('claude-trofa', 0.6, 0.06), acct('claude-bio', 0.03, 0.34)], 'balanced', NOW, null);
    expect(names(r.ordered)).toEqual(['claude-bio', 'claude-trofa']);
    expect(r.scores.map((s) => s.score)).toEqual([0.34, 0.6]);
    const why = explainChoice('balanced', r.scores, null);
    expect(why).toBe('balanced: claude-bio 0.34 (5h 3%, 7d 34%) · claude-trofa 0.60 (5h 60%, 7d 6%)');
  });

  it('adds the run share: one run is a bigger step on a smaller capacity', () => {
    // Both at 30 % / 30 %; a's 5h window holds $10 (cost 3 / 0.3), b's $50. A $2 run: a → 0.5, b → 0.34.
    const a = acct('a', 0.3, 0.3, { cost5: 3 });
    const b = acct('b', 0.3, 0.3, { cost5: 15 });
    const r = rankAccounts([a, b], 'balanced', NOW, 2);
    expect(names(r.ordered)).toEqual(['b', 'a']);
    expect(r.scores[0]).toMatchObject({ name: 'b', five_hour: { capacity_usd: 50, share: 0.04 } });
    expect(r.scores[1]).toMatchObject({ name: 'a', five_hour: { capacity_usd: 10, share: 0.2 } });
    expect(explainChoice('balanced', r.scores, 2)).toContain('a 0.50 (5h 30% +20%, 7d 30%)');
    expect(explainChoice('balanced', r.scores, 2)).toMatch(/run ≈ \$2\.00$/);
  });

  it('no capacity estimate below 10 % utilization; such an account borrows the median of the others', () => {
    const known = acct('known', 0.5, 0.2, { cost5: 5 }); // $10 per 5 h
    const fresh = acct('fresh', 0.05, 0.05, { cost5: 4 }); // 5 %: too small a sample
    const r = rankAccounts([known, fresh], 'balanced', NOW, 1);
    const f = r.scores.find((s) => s.name === 'fresh')!;
    expect(f.five_hour.capacity_usd).toBeNull();
    expect(f.five_hour.share).toBe(0.1);
    expect(names(r.ordered)).toEqual(['fresh', 'known']);
  });

  it('a window whose reset has passed counts as 0 %; our count from before the window gives no estimate', () => {
    const old = acct('old', 0.9, 0.1);
    old.provider_limits!.windows[0]!.resets_at = iso(NOW - H);
    const stale = acct('stale', 0.4, 0.1, { cost5: 4 });
    stale.usage_windows.five_hour.window_start = iso(NOW - 12 * H);
    const r = rankAccounts([stale, old], 'balanced', NOW, 1);
    expect(r.scores.find((s) => s.name === 'old')?.five_hour.utilization).toBe(0);
    expect(r.scores.find((s) => s.name === 'stale')?.five_hour.capacity_usd).toBeNull();
    expect(names(r.ordered)).toEqual(['old', 'stale']);
  });

  it('ties keep the pool order; accounts without reports tie at 0; API keys come last', () => {
    const r = rankAccounts(
      [
        acct('key', null, null, { kind: 'api_key' }),
        acct('x', 0.204, 0.1),
        acct('y', 0.2, 0.1),
        acct('new', null, null),
      ],
      'balanced',
      NOW,
      null,
    );
    expect(names(r.ordered)).toEqual(['new', 'x', 'y', 'key']);
    expect(explainChoice('balanced', r.scores, null)).toContain('key (API key, after subscriptions)');
  });

  it('a bigger plan carries proportionally more work: Pro ($10/5h) vs Max 5x ($50/5h), $1 runs', () => {
    // Both start at 10 % with our usage known, so the capacities are estimable; each run adds its cost to our count
    // and its share to the provider's utilization (what the provider would report next).
    const caps: Record<string, number> = { pro: 10, max: 50 };
    const state: Record<string, { u: number; cost: number }> = { pro: { u: 0.1, cost: 1 }, max: { u: 0.1, cost: 5 } };
    const runs: Record<string, number> = { pro: 0, max: 0 };
    for (let i = 0; i < 36; i++) {
      const pool = ['pro', 'max'].map((n) =>
        acct(n, state[n]!.u, state[n]!.u, { cost5: state[n]!.cost, cost7: state[n]!.cost }),
      );
      const pick = rankAccounts(pool, 'balanced', NOW, 1).ordered[0]!.name;
      runs[pick]! += 1;
      state[pick]!.cost += 1;
      state[pick]!.u += 1 / caps[pick]!;
    }
    expect(runs.max! / runs.pro!).toBeGreaterThanOrEqual(4);
    expect(runs.max! / runs.pro!).toBeLessThanOrEqual(6);
    // Utilization percentages stay close (within one Pro run).
    expect(Math.abs(state.max!.u - state.pro!.u)).toBeLessThanOrEqual(0.1 + 1e-9);
  });
});

describe('rankAccounts: pace', () => {
  it('prefers the account furthest below its weekly pace', () => {
    // a: 50 % used, week 6/7 elapsed (resets in 24 h) → −0.36; b: 30 % used, 3/7 elapsed (resets in 96 h) → −0.13.
    const a = acct('a', 0.1, 0.5, { weekResetH: 24 });
    const b = acct('b', 0.1, 0.3, { weekResetH: 96 });
    const r = rankAccounts([b, a], 'pace', NOW, null);
    expect(names(r.ordered)).toEqual(['a', 'b']);
    expect(r.scores[0]).toMatchObject({ name: 'a', score: -0.357, weekly_elapsed: 0.857 });
    expect(explainChoice('pace', r.scores, null)).toContain('a -0.36 (5h 10%, 7d 50%, week 86% elapsed)');
  });

  it(`puts an account at or above ${PACE_FIVE_HOUR_MAX * 100} % of its 5 h window last while another has room`, () => {
    const hot = acct('hot', 0.85, 0.1, { weekResetH: 24 }); // far below pace, but its 5 h window is hot
    const cool = acct('cool', 0.2, 0.4, { weekResetH: 96 });
    const r = rankAccounts([hot, cool], 'pace', NOW, null);
    expect(names(r.ordered)).toEqual(['cool', 'hot']);
    expect(explainChoice('pace', r.scores, null)).toContain('5h hot');
    // Both hot: by pace again.
    const r2 = rankAccounts([acct('h2', 0.9, 0.4, { weekResetH: 96 }), hot], 'pace', NOW, null);
    expect(names(r2.ordered)).toEqual(['hot', 'h2']);
  });
});

describe('rankAccounts: plans without a measured capacity (VM-970)', () => {
  const planned = (name: string, plan: string | null, u: number, cost = 0) => ({
    ...acct(name, u, u, { cost5: cost, cost7: cost }),
    provider: 'claude' as const,
    plan,
  });

  it('nothing measured yet: the nominal capacity times the plan ratio — a run is a 5x smaller step on Max 5x', () => {
    // Both at 5 % (too little to measure). A $2 run: Pro $10 per 5 h → +20 %, Max 5x $50 → +4 %.
    const r = rankAccounts([planned('pro', 'pro', 0.05), planned('max', 'max_5x', 0.05)], 'balanced', NOW, 2);
    expect(names(r.ordered)).toEqual(['max', 'pro']);
    expect(r.scores.find((x) => x.name === 'pro')?.five_hour.share).toBe(0.2);
    expect(r.scores.find((x) => x.name === 'max')?.five_hour.share).toBe(0.04);
  });

  it('one plan measured: the other borrows its capacity per plan unit', () => {
    // Pro measured: $3 at 30 % → $10 per 5 h = $10 per unit; the unmeasured Max 20x → $200, a $2 run +1 %.
    const r = rankAccounts([planned('pro', 'pro', 0.3, 3), planned('max', 'max_20x', 0.05)], 'balanced', NOW, 2);
    expect(r.scores.find((x) => x.name === 'max')?.five_hour.share).toBe(0.01);
  });

  it('a Pro and a Max 5x account starting cold: the Max one takes several times more runs', () => {
    const caps: Record<string, number> = { pro: 10, max: 50 };
    const state: Record<string, { u: number; cost: number }> = { pro: { u: 0, cost: 0 }, max: { u: 0, cost: 0 } };
    const runs: Record<string, number> = { pro: 0, max: 0 };
    for (let i = 0; i < 30; i++) {
      const pool = [
        planned('pro', 'pro', state.pro!.u, state.pro!.cost),
        planned('max', 'max_5x', state.max!.u, state.max!.cost),
      ];
      const pick = rankAccounts(pool, 'balanced', NOW, 1).ordered[0]!.name;
      runs[pick]! += 1;
      state[pick]!.cost += 1;
      state[pick]!.u += 1 / caps[pick]!;
    }
    expect(runs.max! / runs.pro!).toBeGreaterThanOrEqual(4);
  });
});

describe('rankAccounts: implausible capacity estimates (VM-1163)', () => {
  const planned = (
    name: string,
    u5: number,
    u7: number,
    cost5: number,
    cost7: number,
    plan: string | null = 'max_20x',
  ) => ({
    ...acct(name, u5, u7, { cost5, cost7, weekResetH: 144 }),
    provider: 'claude' as const,
    plan,
  });

  it('the trofa case: $2.14 counted at 42 % weekly does not make it unpickable next to bio at 47 %/63 %', () => {
    // trofa's counter lost its week ($2.14 left → $5.10 per week); bio's is right ($517 at 47 % → $1100 per week).
    const trofa = planned('claude-trofa', 0.1, 0.42, 0.5, 2.14);
    const bio = planned('claude-bio', 0.63, 0.47, 50, 517);
    const r = rankAccounts([bio, trofa], 'balanced', NOW, 7.1);
    expect(names(r.ordered)).toEqual(['claude-trofa', 'claude-bio']);
    const t = r.scores.find((s) => s.name === 'claude-trofa')!;
    expect(t.weekly).toMatchObject({ capacity_usd: 1100, discarded_usd: 5.1, discarded_for: 'peers' });
    expect(t.score).toBeLessThan(0.5);
    const why = explainChoice('balanced', r.scores, 7.1);
    expect(why).toContain('claude-trofa 0.43 (5h 10% +');
    expect(why).toContain('7d 42% +1% [capacity $5.10 discarded, $1100 of peers]');
    // Pace picks it too: further below its weekly pace with a plausible run share.
    expect(names(rankAccounts([bio, trofa], 'pace', NOW, 7.1).ordered)[0]).toBe('claude-trofa');
  });

  it('peers of another plan count per plan unit; a plausible smaller estimate is kept', () => {
    // Max 5x measured at $300/week (= $60 per unit); a Max 20x at $400 is 1/3 of its $1200 reference: kept.
    const five = planned('five', 0.1, 0.5, 1, 150, 'max_5x');
    const twenty = planned('twenty', 0.1, 0.5, 1, 200, 'max_20x');
    const r = rankAccounts([five, twenty], 'balanced', NOW, 1);
    expect(r.scores.find((s) => s.name === 'twenty')!.weekly).toMatchObject({ capacity_usd: 400 });
    expect(r.scores.find((s) => s.name === 'twenty')!.weekly.discarded_usd).toBeUndefined();
    // At $100 per week (< $1200 / 5) it is discarded for $1200.
    const low = planned('twenty', 0.1, 0.5, 1, 50, 'max_20x');
    const r2 = rankAccounts([five, low], 'balanced', NOW, 1);
    expect(r2.scores.find((s) => s.name === 'twenty')!.weekly).toMatchObject({
      capacity_usd: 1200,
      discarded_usd: 100,
    });
  });

  it('no peers: the plan nominal is the reference; no plan and no peers: the estimate is used', () => {
    const alone = planned('alone', 0.1, 0.42, 0.5, 2.14, 'max_5x'); // nominal Max 5x week = $500
    const r = rankAccounts([alone], 'balanced', NOW, 1);
    expect(r.scores[0]!.weekly).toMatchObject({ capacity_usd: 500, discarded_usd: 5.1, discarded_for: 'plan' });
    expect(explainChoice('balanced', r.scores, 1)).toContain('[capacity $5.10 discarded, $500 of plan nominal]');
    const unknown = planned('unknown', 0.1, 0.42, 0.5, 2.14, null);
    expect(rankAccounts([unknown], 'balanced', NOW, 1).scores[0]!.weekly).toMatchObject({ capacity_usd: 5.1 });
    expect(rankAccounts([unknown], 'balanced', NOW, 1).scores[0]!.weekly.discarded_usd).toBeUndefined();
  });

  it('accounts of another provider are no peers', () => {
    const trofa = planned('claude-trofa', 0.1, 0.42, 0.5, 2.14, null);
    const codex = { ...planned('codex-a', 0.1, 0.5, 50, 500, null), provider: 'codex' as const };
    const r = rankAccounts([codex, trofa], 'balanced', NOW, 1);
    expect(r.scores.find((s) => s.name === 'claude-trofa')!.weekly.discarded_usd).toBeUndefined();
  });
});

describe('accountHeadroom (VM-1191)', () => {
  it('is what the tighter window has left: capacity × (1 − utilization)', () => {
    // 5-hour: $4 at 50 % → $8 capacity, $4 left; weekly: $10 at 20 % → $50, $40 left.
    expect(accountHeadroom(acct('a', 0.5, 0.2, { cost5: 4, cost7: 10 }), NOW)).toEqual({
      usd: 4,
      window: '5-hour',
      utilization: 0.5,
      capacity_usd: 8,
      capacity_from: 'measured',
    });
    expect(accountHeadroom(acct('a', 0.1, 0.9, { cost5: 1, cost7: 45 }), NOW)).toMatchObject({
      window: 'weekly',
      capacity_usd: 50,
    });
  });

  it('is unknown for API keys, unreported windows and accounts without a capacity', () => {
    expect(accountHeadroom(acct('k', 0.5, 0.5, { cost5: 1, cost7: 1, kind: 'api_key' }), NOW)).toBeNull();
    expect(accountHeadroom(acct('n', null, null), NOW)).toBeNull();
    expect(accountHeadroom(acct('z', 0.5, 0.5), NOW)).toBeNull(); // nothing measured, no plan
  });

  it("uses the plan's nominal capacity when nothing is measured or the measurement is implausibly small", () => {
    // Max 5x: $50 per 5 hours nominal. Nothing measured: 90 % used → $5 left.
    const p = accountHeadroom({ ...acct('p', 0.9, null), plan: 'max_5x' }, NOW)!;
    expect(p.usd).toBeCloseTo(5);
    expect(p.capacity_from).toBe('plan');
    // $0.01 at 50 % measures $0.02, below 1/5 of $50: the plan's figure wins.
    expect(accountHeadroom({ ...acct('q', 0.5, null, { cost5: 0.01 }), plan: 'max_5x' }, NOW)).toMatchObject({
      usd: 25,
      capacity_from: 'plan',
    });
  });
});
