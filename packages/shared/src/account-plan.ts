/**
 * Account usage windows and subscription plans (VM-969, VM-970) without zod: the vibem CLI bundle uses them and must
 * not pull in the zod schemas (task 227, VM-1095). `schemas/account.ts` re-exports them next to the schemas.
 */
import type { ProviderLimitWindow, ProviderLimits, UsageWindow } from './schemas/account.js';

/** Our usage windows (`usage_windows`) and the provider windows they follow (VM-969). */
export const USAGE_WINDOWS = {
  five_hour: { spanMs: 5 * 3_600_000, provider: ['five_hour', 'primary'] },
  weekly: { spanMs: 7 * 24 * 3_600_000, provider: ['seven_day', 'secondary'] },
} as const;
export type UsageWindowKey = keyof typeof USAGE_WINDOWS;

/** Below this provider utilization our usage is too small a sample to estimate a window's capacity (VM-969). */
export const CAPACITY_MIN_UTILIZATION = 0.1;
/** Our window counts as aligned with the provider's when their starts differ by at most this (VM-969). */
export const WINDOW_ALIGN_TOLERANCE_MS = 60_000;

/** The provider window behind one of our usage windows (`five_hour`/`primary`, `seven_day`/`secondary`). */
export function providerWindowOf(
  limits: ProviderLimits | null | undefined,
  key: UsageWindowKey,
): ProviderLimitWindow | undefined {
  const names: readonly string[] = USAGE_WINDOWS[key].provider;
  return limits?.windows.find((w) => names.includes(w.name));
}

/**
 * When the provider's current window started (VM-969): its reset minus its length (the provider's `window_minutes`
 * when it says, else 5 h / 7 days); null when unknown or the reported reset has passed (a new window began since).
 */
export function providerWindowStart(
  limits: ProviderLimits | null | undefined,
  key: UsageWindowKey,
  now: number,
): number | null {
  const w = providerWindowOf(limits, key);
  const reset = w?.resets_at ? Date.parse(w.resets_at) : NaN;
  if (!w || !Number.isFinite(reset) || reset <= now) return null;
  const span = w.window_minutes ? w.window_minutes * 60_000 : USAGE_WINDOWS[key].spanMs;
  return reset - span;
}

/**
 * Estimated cost (USD) one provider window of the account holds (VM-969): our cost in the window / the provider's
 * utilization — only from {@link CAPACITY_MIN_UTILIZATION}, while the reported window has not reset, and when our
 * window starts with the provider's (or inside it, for counts from before the alignment); null otherwise.
 */
export function windowCapacity(
  a: { provider_limits?: ProviderLimits | null; usage_windows: Record<UsageWindowKey, UsageWindow> },
  key: UsageWindowKey,
  now: number,
): number | null {
  const w = providerWindowOf(a.provider_limits, key);
  const start = providerWindowStart(a.provider_limits, key, now);
  const ours = a.usage_windows[key];
  if (!w || start === null || !ours?.window_start) return null;
  if (Date.parse(ours.window_start) < start - WINDOW_ALIGN_TOLERANCE_MS) return null;
  const u = Math.min(1, w.utilization);
  return u >= CAPACITY_MIN_UTILIZATION && ours.cost_usd > 0 ? ours.cost_usd / u : null;
}

/** A subscription plan name (VM-970; `AccountPlan` in schemas/account.ts): lower-case, `[a-z0-9_]`, 1–32. */
export const ACCOUNT_PLAN_PATTERN = /^[a-z0-9_]{1,32}$/;

/**
 * Nominal usage capacity of a plan relative to the provider's base plan (VM-970): what the account strategy assumes
 * before VibeMachine has measured a window's capacity (Claude Max 5x/20x: 5 and 20 times Pro; ChatGPT Pro about 6 times
 * Plus). Unknown plans have none.
 */
export const PLAN_CAPACITY_RATIO: Record<string, number> = {
  pro: 1,
  max_5x: 5,
  max_20x: 20,
  plus: 1,
  team: 1,
  business: 1,
  edu: 1,
  enterprise: 1,
};
/** ChatGPT Pro (Codex) differs from Claude Pro: its ratio against Plus. */
export const CODEX_PLAN_CAPACITY_RATIO: Record<string, number> = { ...PLAN_CAPACITY_RATIO, pro: 6 };

/** The nominal capacity ratio of an account's plan (VM-970), null when the plan is unknown. */
export function planRatio(a: { provider: string; plan?: string | null }): number | null {
  if (!a.plan) return null;
  const table = a.provider === 'codex' ? CODEX_PLAN_CAPACITY_RATIO : PLAN_CAPACITY_RATIO;
  return table[a.plan] ?? null;
}

/** `max_20x` → `Max 20x`, `pro` → `Pro` (VM-970). */
export function planLabel(plan: string): string {
  return plan
    .split('_')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}
