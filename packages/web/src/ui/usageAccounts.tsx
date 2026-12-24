/**
 * Usage per account (VM-740): the series of `GET /usage?group=account` named and coloured like the accounts
 * themselves (VM-348 palette) — the Accounts page's daily chart and the Usage page's by-account split.
 */
import { useQuery } from '@tanstack/react-query';
import type { Account } from '@vibem/shared';
import { api } from '../lib/api.js';
import { AccountDot, accountColor } from './accountColors.js';

/** The accounts, for names and colours on the Usage page. */
export function useUsageAccounts() {
  return useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    staleTime: 60_000,
  });
}

/** One account in a per-account chart: `key` = account id, `''` = usage without an account. */
export interface AccountSeries {
  key: string;
  label: string;
  /** The account's provider (the legend's sub-label); null for deleted accounts and usage without one. */
  provider: string | null;
  color: string;
  /** Palette index for {@link AccountDot}; null = the neutral grey. */
  colorIndex: number | null;
}

/** Usage without an account: grey hatching, apart from the plain grey of deleted accounts (a CSS background). */
export const NO_ACCOUNT = 'repeating-linear-gradient(135deg, var(--gray) 0 2px, transparent 2px 4px)';

/** The key of a series point: its account id, `''` without one. */
export const accountKey = (p: { account_id?: string | null }): string => p.account_id ?? '';

/**
 * The accounts that appear in `keys`, in pool order (priority, then name; like the Account pool), then accounts that
 * no longer exist ("deleted account", grey) and usage without an account ("no account", grey hatching).
 */
export function accountSeries(keys: Iterable<string>, accounts: readonly Account[]): AccountSeries[] {
  const seen = new Set(keys);
  const known = [...accounts]
    .filter((a) => seen.has(a.id))
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
    .map((a) => ({
      key: a.id,
      label: a.name,
      provider: a.provider,
      color: accountColor(a.color),
      colorIndex: a.color,
    }));
  const ids = new Set(accounts.map((a) => a.id));
  const deleted = [...seen]
    .filter((k) => k !== '' && !ids.has(k))
    .sort()
    .map((k) => ({ key: k, label: 'deleted account', provider: null, color: 'var(--gray)', colorIndex: null }));
  const none = seen.has('')
    ? [{ key: '', label: 'no account', provider: null, color: NO_ACCOUNT, colorIndex: null }]
    : [];
  return [...known, ...deleted, ...none];
}

/** The legend: a dot in the account's colour, its name and the provider in small type (VM-740). */
export function AccountLegend({ series }: { series: readonly AccountSeries[] }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-testid="account-legend">
      {series.map((s) => (
        <span key={s.key || 'none'} className="inline-flex min-w-0 items-center gap-1.5">
          {s.colorIndex !== null ? (
            <AccountDot color={s.colorIndex} size={10} />
          ) : (
            <span
              aria-hidden="true"
              className="inline-block size-2.5 shrink-0 rounded-full"
              style={{ background: s.color }}
            />
          )}
          <span className="truncate">{s.label}</span>
          {s.provider ? <span className="font-mono text-[11px] text-tx3">{s.provider}</span> : null}
        </span>
      ))}
    </span>
  );
}
