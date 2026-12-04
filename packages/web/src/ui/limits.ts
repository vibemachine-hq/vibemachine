/** Provider-reported account limits in the UI (task 528): Accounts page bars and the Dashboard accounts card. */
import { accountLimitedUntil, type Account } from '@vibem/shared';
import { useEffect, useState } from 'react';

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

/** What the limit state is judged from: the stored state and the provider-reported windows (VM-738). */
export type LimitFields = Pick<Account, 'state' | 'limited_until'> & Partial<Pick<Account, 'provider_limits'>>;

/**
 * Until when the account is at its limit as of `now`, null when it is not (VM-738): the stored `limited_until` while
 * ahead, or later the reset of a provider-reported 5 h / weekly window at 100 % — the master places no run there.
 */
export function limitedUntil(a: LimitFields, now = Date.now()): string | null {
  return accountLimitedUntil(a, now);
}

/**
 * The state to show (task VM-452): `limited` whose `limited_until` has passed is `ok` — the master stores that on its
 * next read, but a page loaded before the reset must not keep a red pill. An `ok` account whose provider window is
 * full until a future reset shows `limited` (VM-738).
 */
export function shownState(a: LimitFields, now = Date.now()): Account['state'] {
  if (limitedUntil(a, now)) return 'limited';
  return a.state === 'limited' ? 'ok' : a.state;
}

/** The earliest limit reset still ahead of `now` among limited accounts (ms), null when none. */
export function nextLimitReset(accounts: readonly LimitFields[] | undefined, now = Date.now()): number | null {
  let next: number | null = null;
  for (const a of accounts ?? []) {
    const until = limitedUntil(a, now);
    if (!until) continue;
    const at = Date.parse(until);
    if (Number.isFinite(at) && at > now && (next === null || at < next)) next = at;
  }
  return next;
}

/**
 * The time to judge {@link shownState} by (task VM-482): re-renders the moment the next shown limit resets, so a page
 * left open across a reset turns the `limited` pill into `ok` without a reload or a refetch.
 */
export function useLimitResetNow(accounts: readonly LimitFields[] | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  const current = Date.now();
  const next = nextLimitReset(accounts, Math.max(now, current));
  useEffect(() => {
    if (next === null) return;
    // setTimeout overflows above ~24.8 days; it then fires early and schedules again.
    const t = window.setTimeout(() => setNow(Date.now()), Math.min(next - Date.now() + 50, 2 ** 31 - 1));
    return () => window.clearTimeout(t);
  }, [next]);
  return Math.max(now, current);
}

/** "just now" / "3 min ago" / "2 h ago" / "3 d ago". */
export function ageLabel(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
}
