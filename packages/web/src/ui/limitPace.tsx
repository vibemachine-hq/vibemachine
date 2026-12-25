/**
 * Limit pacing in words (task VM-1810, part of VM-1759): per subscription account and window, how long it lasts at the
 * current pace — "lasts until ~16:40 at this pace" or "lasts until the reset (21:00)" — from the forecast of
 * `GET /usage/accounts` (VM-1008, VM-1808). The dashboard's Accounts card and the project page show it.
 */
import { useQuery } from '@tanstack/react-query';
import type { Account, AccountUsage, AccountUsageReport, AccountUsageWindow } from '@vibem/shared';
import { api } from '../lib/api.js';
import { resetLabel } from '../pages/AccountsPage.js';
import { STATUS_ORDER, type StatusItem } from './status.js';

export interface PaceText {
  text: string;
  /** red: limited, used up or out within the hour; null: nothing to worry about (or nothing known). */
  tone: 'red' | 'yellow' | null;
  /** When the window stops the account (limited until, or the estimated end); null when it lasts to the reset. */
  endsAt: number | null;
}

export const WINDOW_SHORT: Record<AccountUsageWindow['key'], string> = { five_hour: '5 h', weekly: 'weekly' };
const HOUR = 3_600_000;

/** The pace of one window. `limitedUntil`: the account is at its limit until then. */
export function windowPace(
  w: Pick<AccountUsageWindow, 'forecast' | 'resets_at' | 'status'>,
  limitedUntil: string | null,
  now = Date.now(),
): PaceText {
  if (limitedUntil && Date.parse(limitedUntil) > now) {
    return { text: `limited until ${resetLabel(limitedUntil, now)}`, tone: 'red', endsAt: now };
  }
  if (!w.forecast) return { text: 'no estimate yet', tone: null, endsAt: null };
  if (w.forecast.resets_first) {
    return {
      text: w.resets_at ? `lasts until the reset (${resetLabel(w.resets_at, now)})` : 'lasts until the reset',
      tone: null,
      endsAt: null,
    };
  }
  const at = Date.parse(w.forecast.exhaust_at);
  if (at <= now + 60_000) return { text: 'used up at this pace', tone: 'red', endsAt: now };
  return {
    text: `lasts until ~${resetLabel(w.forecast.exhaust_at, now)} at this pace`,
    tone: at - now < HOUR ? 'red' : at - now < 3 * HOUR ? 'yellow' : null,
    endsAt: at,
  };
}

/** Each window of an account with its pace, 5 h first; a limited account is one line ("limited until 17:56"). */
export function accountPaces(
  a: Pick<AccountUsage, 'windows' | 'limited_until'>,
  now = Date.now(),
): (PaceText & { key: AccountUsageWindow['key'] | 'limited'; label: string })[] {
  if (a.limited_until && Date.parse(a.limited_until) > now && a.windows.length) {
    return [{ key: 'limited', label: '', ...windowPace(a.windows[0]!, a.limited_until, now) }];
  }
  return [...a.windows]
    .sort((x, y) => (x.key === y.key ? 0 : x.key === 'five_hour' ? -1 : 1))
    .map((w) => ({ key: w.key, label: WINDOW_SHORT[w.key], ...windowPace(w, a.limited_until, now) }));
}

/** The window that stops the account first (limited or out soonest); else its first window; null without windows. */
export function bindingPace(
  a: Pick<AccountUsage, 'windows' | 'limited_until'>,
  now = Date.now(),
): (PaceText & { label: string }) | null {
  const all = accountPaces(a, now);
  if (!all.length) return null;
  const ending = all.filter((p) => p.endsAt !== null).sort((x, y) => x.endsAt! - y.endsAt!);
  return ending[0] ?? all.find((p) => p.text !== 'no estimate yet') ?? all[0]!;
}

/** Subscription accounts a project's runs may use: enabled, allowed for it (an empty list allows every project). */
export function projectSubscriptions(
  usage: readonly AccountUsage[],
  accounts: readonly Pick<Account, 'id' | 'allowed_projects'>[],
  projectId: string,
): AccountUsage[] {
  const allowed = new Map(accounts.map((a) => [a.id, a.allowed_projects]));
  return usage.filter((u) => {
    if (u.kind !== 'subscription' || !u.enabled) return false;
    const list = allowed.get(u.id);
    return !list || list.length === 0 || list.includes(projectId);
  });
}

/** The accounts' windows and forecasts (the shortest range: only the current windows are read here). */
export function useAccountPace(enabled = true) {
  return useQuery({
    queryKey: ['usage', 'accounts', 'pace'],
    queryFn: () => api.ops.getAccountUsage({ query: { range: '24h' } }) as Promise<AccountUsageReport>,
    enabled,
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
}

const TONE: Record<NonNullable<PaceText['tone']>, string> = { red: 'text-red font-semibold', yellow: 'text-yellow' };

/** One window's pace as a small line: "5 h lasts until ~16:40 at this pace". */
export function PaceLine({ label, pace, className = '' }: { label: string; pace: PaceText; className?: string }) {
  return (
    <span className={`min-w-0 [overflow-wrap:anywhere] ${pace.tone ? TONE[pace.tone] : 'text-tx3'} ${className}`}>
      {label ? `${label} ${pace.text}` : pace.text}
    </span>
  );
}

export type BoundPace = NonNullable<ReturnType<typeof bindingPace>>;

/** Each account with the window that stops it first; accounts without windows are left out. */
export function paceRows(accounts: readonly AccountUsage[], now = Date.now()): { a: AccountUsage; pace: BoundPace }[] {
  return accounts
    .map((a) => ({ a, pace: bindingPace(a, now) }))
    .filter((r): r is { a: AccountUsage; pace: BoundPace } => r.pace !== null);
}

/** The subscription accounts the project's runs may use (empty while loading). */
export function useProjectSubscriptions(projectId: string): AccountUsage[] {
  const usage = useAccountPace();
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    staleTime: 30_000,
  });
  return projectSubscriptions(usage.data?.accounts ?? [], accounts.data ?? [], projectId);
}

/** "codex-pi limited until 02:51" for the accounts at their limit now (the header's status line, VM-2756); else null. */
export function limitedText(accounts: readonly AccountUsage[], now = Date.now()): string | null {
  const over = paceRows(accounts, now).filter((r) => r.pace.endsAt !== null && r.pace.endsAt <= now);
  return over.length
    ? over.map(({ a, pace }) => `${a.name} ${pace.label ? `${pace.label} ` : ''}${pace.text}`).join(' · ')
    : null;
}

/**
 * The phone status strip's item (VM-1834, design VM-1598): only when an account of the project is limited or runs
 * out before its reset (a toned pace); the Status sheet shows the whole pace line with a link to Usage. On the phone
 * it replaces the line below the bar, which pushed the full-height Controller tab under the strip.
 */
export function limitsStatusItem(accounts: readonly AccountUsage[], now = Date.now()): StatusItem | null {
  const warn = paceRows(accounts, now).filter((r) => r.pace.tone !== null);
  const first = warn.find((r) => r.pace.tone === 'red') ?? warn[0];
  if (!first) return null;
  const over = first.pace.endsAt !== null && first.pace.endsAt <= now;
  return {
    key: 'limits',
    tone: first.pace.tone === 'red' ? 'red' : 'yellow',
    short: `${first.a.name} ${over ? 'limited' : 'limit near'}`,
    text: `Limits: ${warn.map(({ a, pace }) => `${a.name} ${pace.label ? `${pace.label} ` : ''}${pace.text}`).join(' · ')}`,
    order: STATUS_ORDER.limits,
    action: { kind: 'link', label: 'Usage', to: '/usage' },
    detail: 'limits',
  };
}

/**
 * The project page's pace line (VM-1810): for each subscription account its runs may use, the window that stops it
 * first — "Claude Max 5 h lasts until ~16:40 at this pace · Codex weekly lasts until the reset (Wed 09:00)". Nothing
 * without subscription accounts.
 */
export function ProjectPaceLine({
  projectId,
  now = Date.now(),
  warnOnly = false,
}: {
  projectId: string;
  now?: number;
  /** Simple mode (VM-2198): only accounts that are limited or run out before their reset; none → no line. */
  warnOnly?: boolean;
}) {
  return <PaceSummary accounts={useProjectSubscriptions(projectId)} now={now} warnOnly={warnOnly} />;
}

/** The line itself (the component test's subject). */
export function PaceSummary({
  accounts,
  now = Date.now(),
  warnOnly = false,
}: {
  accounts: readonly AccountUsage[];
  now?: number;
  warnOnly?: boolean;
}) {
  // A toned pace = limited or running out before the reset (the same rows as the phone strip's limits item).
  const rows = paceRows(accounts, now).filter((r) => !warnOnly || r.pace.tone !== null);
  if (!rows.length) return null;
  return (
    <p data-testid="project-pace" className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px]">
      <span className="text-tx3">Limits</span>
      {rows.map(({ a, pace }, i) => (
        <span key={a.id} className="min-w-0">
          {i > 0 ? <span className="mr-2 text-tx3">·</span> : null}
          <span className="text-tx2">{a.name}</span> <PaceLine label={pace.label} pace={pace} />
        </span>
      ))}
    </p>
  );
}
