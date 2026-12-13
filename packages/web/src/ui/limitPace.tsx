/**
 * How long an account's limit lasts at the current pace (task VM-1810, part of VM-1759): the dashboard's account rows
 * and the project page's limits line say "5 h lasts until ~14:20 at this pace", "weekly lasts until the reset (Mon
 * 09:00)" or "limited until 15:00", from the forecast of `GET /usage/accounts` (VM-1008/VM-1808). One line per account:
 * its binding window — the one that runs out first; when every window resets first, the one that resets first.
 */
import { useQuery } from '@tanstack/react-query';
import type { Account, AccountUsage, AccountUsageQuery, AccountUsageReport, AccountUsageWindow } from '@vibem/shared';
import { api } from '../lib/api.js';
import { resetLabel } from '../pages/AccountsPage.js';
import { accountUsageKey } from '../pages/usage/AccountsSection.js';
import { AccountLabel } from './accountColors.js';
import { STATUS_ORDER, type StatusItem } from './status.js';

export type PaceTone = 'red' | 'yellow' | null;

export interface AccountPace {
  window: AccountUsageWindow['key'] | null;
  text: string;
  tone: PaceTone;
}

const WINDOW_SHORT: Record<AccountUsageWindow['key'], string> = { five_hour: '5 h', weekly: 'weekly' };
/** A window that runs out within this is near its limit (red); later ones are yellow. */
const NEAR_MS = 3_600_000;

/** A window's own line: null without a pace yet (no estimate). */
export function windowPace(w: AccountUsageWindow, now = Date.now()): AccountPace | null {
  if (!w.forecast) return null;
  const label = WINDOW_SHORT[w.key];
  if (w.forecast.resets_first) {
    return {
      window: w.key,
      text: `${label} lasts until the reset${w.resets_at ? ` (${resetLabel(w.resets_at, now)})` : ''}`,
      tone: null,
    };
  }
  const at = Date.parse(w.forecast.exhaust_at);
  if (at <= now + 60_000) return { window: w.key, text: `${label} runs out now at this pace`, tone: 'red' };
  return {
    window: w.key,
    text: `${label} lasts until ~${resetLabel(w.forecast.exhaust_at, now)} at this pace`,
    tone: at - now < NEAR_MS ? 'red' : 'yellow',
  };
}

/**
 * The account's line: limited (until its reset) first, else the window that runs out first, else the one that resets
 * first; null when no window has an estimate.
 */
export function accountPace(
  a: Pick<AccountUsage, 'state' | 'limited_until' | 'windows'>,
  now = Date.now(),
): AccountPace | null {
  if (a.state === 'limited' || (a.limited_until && Date.parse(a.limited_until) > now)) {
    return {
      window: null,
      text: a.limited_until ? `limited until ${resetLabel(a.limited_until, now)}` : 'limited',
      tone: 'red',
    };
  }
  const paced = a.windows.flatMap((w) => {
    const p = windowPace(w, now);
    return p ? [{ w, p }] : [];
  });
  const exhausting = paced
    .filter(({ w }) => !w.forecast!.resets_first)
    .sort((x, y) => Date.parse(x.w.forecast!.exhaust_at) - Date.parse(y.w.forecast!.exhaust_at));
  if (exhausting[0]) return exhausting[0].p;
  const resetting = [...paced].sort(
    (x, y) => Date.parse(x.w.resets_at ?? '9999-12-31') - Date.parse(y.w.resets_at ?? '9999-12-31'),
  );
  return resetting[0]?.p ?? null;
}

const TONE_CLASS: Record<'red' | 'yellow' | 'none', string> = {
  red: 'text-red',
  yellow: 'text-yellow',
  none: 'text-tx3',
};

/** One pace line (no account name): the dashboard's row has the name already. */
export function PaceText({ pace, className = '' }: { pace: AccountPace; className?: string }) {
  return (
    <span data-testid="limit-pace" className={`${TONE_CLASS[pace.tone ?? 'none']} ${className}`}>
      {pace.text}
    </span>
  );
}

/** The short history the pace lines need (the Usage page's query of the last 24 h, shared through its key). */
const PACE_QUERY: AccountUsageQuery = { range: '24h' };

export function useAccountPace() {
  return useQuery({
    queryKey: accountUsageKey(PACE_QUERY),
    queryFn: () => api.ops.getAccountUsage({ query: PACE_QUERY }) as Promise<AccountUsageReport>,
    refetchInterval: 60_000,
  });
}

/** The accounts a project's runs may use: enabled, and allowed for it (an empty list allows every project). */
export function projectAccounts(
  usage: readonly AccountUsage[],
  accounts: readonly Pick<Account, 'id' | 'allowed_projects' | 'priority'>[],
  projectId: string,
): AccountUsage[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return usage
    .filter((u) => {
      const a = byId.get(u.id);
      return u.enabled && a && (a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId));
    })
    .sort((x, y) => byId.get(x.id)!.priority - byId.get(y.id)!.priority);
}

export interface ProjectPaceRow {
  a: AccountUsage;
  pace: AccountPace;
}

/** The project's accounts with an estimate and their line, in priority order (empty while loading). */
export function useProjectPace(projectId: string): ProjectPaceRow[] {
  const usage = useAccountPace();
  const accounts = useQuery({
    queryKey: ['accounts', 'pace'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 50 } })).items as Account[],
    staleTime: 60_000,
  });
  if (!usage.data || !accounts.data) return [];
  const now = Date.now();
  return projectAccounts(usage.data.accounts, accounts.data, projectId).flatMap((a) => {
    const pace = accountPace(a, now);
    return pace ? [{ a, pace }] : [];
  });
}

/**
 * The phone status strip's item (design VM-1598): only when an account of the project runs out before its reset or
 * is limited; the Status sheet shows the whole limits line.
 */
export function limitsStatusItem(rows: readonly ProjectPaceRow[]): StatusItem | null {
  const warn = rows.filter((r) => r.pace.tone !== null);
  const first = warn.find((r) => r.pace.tone === 'red') ?? warn[0];
  if (!first) return null;
  return {
    key: 'limits',
    tone: first.pace.tone === 'red' ? 'red' : 'yellow',
    short: `${first.a.name} ${first.pace.window === null ? 'limited' : 'limit near'}`,
    text: warn.map((r) => `${r.a.name}: ${r.pace.text}`).join(' · '),
    order: STATUS_ORDER.limits,
    action: { kind: 'link', label: 'Usage', to: '/usage' },
    detail: 'limits',
  };
}

/** The project page's limits line: each usable account with an estimate, binding window first; nothing without one. */
export function ProjectLimitsLine({ projectId }: { projectId: string }) {
  const rows = useProjectPace(projectId);
  if (!rows.length) return null;
  return (
    <p
      data-testid="project-limits-line"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3"
    >
      <span className="text-tx2">Limits</span>
      {rows.map(({ a, pace }) => (
        <span key={a.id} className="inline-flex min-w-0 items-center gap-1.5">
          <AccountLabel name={a.name} color={a.color} />
          <PaceText pace={pace} />
        </span>
      ))}
    </p>
  );
}
