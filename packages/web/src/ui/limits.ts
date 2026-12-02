/** Provider-reported account limits in the UI (task 528): Accounts page bars and the Dashboard accounts card. */
import type { Account } from '@vibem/shared';

/** Provider window names per column (task 528): Claude `five_hour` / `seven_day`, Codex `primary` / `secondary`. */
export const PROVIDER_WINDOWS = { five: ['five_hour', 'primary'], week: ['seven_day', 'secondary'] } as const;

/**
 * The provider-reported share of a window as of `now` (task 528): `pct` 0–100 from `utilization`, the provider's reset
 * time and the report's age. A reset in the past means the window restarted since the report (0 % until the next).
 * null = the provider never reported it (unknown, not 0 %).
 */
export function providerWindow(
  a: Pick<Account, 'provider_limits'>,
  which: keyof typeof PROVIDER_WINDOWS,
  now = Date.now(),
): { pct: number; resetAt: string | null; status: string | null; updatedAt: string; stale: boolean } | null {
  const limits = a.provider_limits;
  const w = limits?.windows.find((x) => (PROVIDER_WINDOWS[which] as readonly string[]).includes(x.name));
  if (!limits || !w) return null;
  const stale = w.resets_at !== null && Date.parse(w.resets_at) <= now;
  return {
    pct: stale ? 0 : Math.min(100, Math.round(w.utilization * 100)),
    resetAt: stale ? null : w.resets_at,
    status: w.status,
    updatedAt: limits.updated_at,
    stale,
  };
}

/**
 * The state to show (task VM-452): `limited` whose `limited_until` has passed is `ok` — the master stores that on its
 * next read, but a page loaded before the reset must not keep a red pill.
 */
export function shownState(a: Pick<Account, 'state' | 'limited_until'>, now = Date.now()): Account['state'] {
  if (a.state !== 'limited') return a.state;
  return a.limited_until && Date.parse(a.limited_until) > now ? 'limited' : 'ok';
}

/** "just now" / "3 min ago" / "2 h ago" / "3 d ago". */
export function ageLabel(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
}
