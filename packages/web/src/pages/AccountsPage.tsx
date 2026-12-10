/**
 * Accounts (task 71, DESIGN §5 `Accounts`): the provider account pool in selection order — state, 5 h and weekly
 * windows with reset times (an elapsed window counts as empty), limited-until, nodes where logged in, allowed
 * projects — and the on-limit policy card.
 *
 * Pool order is what placement uses (SPEC §9): accounts named in config `limits.account_order` first, then priority,
 * then name. Up/down writes the whole order to the global `limits.account_order` (PATCH /config with If-Match), the
 * on-limit segmented writes `limits.on_limit` the same way. Keys: `['accounts', …]` for accounts, `['config', …]`
 * for the global config document (so `account.*` / `config.*` live events refresh them).
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  planLabel,
  windowCapacity,
  type Account,
  type AccountRefreshResult,
  type ConfigDocument,
  type Node,
  type UsageReport,
  type UsageWindow,
} from '@vibem/shared';
import { ArrowDown, ArrowUp, KeyRound, Pencil, Plus, RefreshCw } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { AccountColorPicker, AccountLabel, accountColor } from '../ui/accountColors.js';
import { tokens } from '../ui/format.js';
import { Card, CardHeader, EmptyState, Note, Pill, type Tone } from '../ui/kit.js';
import { useProjectMap } from '../ui/projects.js';
import { AccountLegend, accountKey, accountSeries } from '../ui/usageAccounts.js';
import { AddAccountDialog, CredentialDialog } from './AccountAdd.js';
import { LoginsMatrix } from './AccountLogins.js';
import { AccountIntegration } from './integrations/AccountIntegration.js';
import { Button, Dialog, Segmented, Toggle } from './controls.js';
import { startOfToday } from './DashboardPage.js';
import { ageLabel, limitedUntil, providerWindow, shownState, useLimitResetNow } from '../ui/limits.js';
import { useNodeList } from './NodesPage.js';
import { useLiveSearchParams } from '../ui/searchParams.js';

export const ACCOUNTS_KEYS = {
  list: ['accounts', 'list'] as const,
  /** The global config document (overrides + effective), for the pool order and the on-limit policy. */
  config: ['config', 'global-doc'] as const,
};

export const ON_LIMIT = ['wait', 'fallback', 'ask'] as const;
export type OnLimit = (typeof ON_LIMIT)[number];

export const WINDOW_MS = { five_hour: 5 * 3_600_000, weekly: 7 * 86_400_000 } as const;

type LimitsConfig = {
  on_limit?: OnLimit;
  fallback?: Record<string, string>;
  wait?: { max_hours?: number; then?: string };
  account_order?: string[];
  /** How a run picks among its usable accounts (VM-968); the order breaks ties. */
  account_strategy?: 'order' | 'balanced' | 'pace';
  /** Accounts per role (VM-503): names per mode; reserved accounts serve only the modes that list them. */
  accounts?: Record<string, string[]>;
  reserved_accounts?: string[];
};

/** Mode keys of `limits.accounts` in display order, with labels (VM-503). */
const ROLE_LABEL: Record<string, string> = {
  dev: 'dev',
  test: 'test',
  merge: 'merge',
  research: 'research',
  design: 'design',
  controller: 'controller',
  global_controller: 'global controller',
  chat: 'chat',
};

/**
 * The roles of an account (VM-503): the modes whose `limits.accounts` list names it, in display order, and whether
 * it is reserved for them (no other mode uses it).
 */
export function accountRoles(limits: LimitsConfig, name: string): { modes: string[]; reserved: boolean } {
  const lists = limits.accounts ?? {};
  const modes = Object.keys(ROLE_LABEL).filter((m) => (lists[m] ?? []).includes(name));
  return { modes, reserved: (limits.reserved_accounts ?? []).includes(name) };
}

// ── Pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A usage window as of `now`: tokens, cost, runs and when it resets (start + span). A window that started more than
 * `span` ago is over and counts as empty (the master only restarts it at the next usage).
 */
export function windowUsage(w: UsageWindow, spanMs: number, now = Date.now()) {
  const start = w.window_start ? Date.parse(w.window_start) : NaN;
  if (!Number.isFinite(start) || now - start >= spanMs) return { tokens: 0, cost_usd: 0, runs: 0, resetAt: null };
  return {
    tokens: w.input + w.output + w.cache_read + w.cache_write,
    cost_usd: w.cost_usd,
    runs: w.runs,
    resetAt: new Date(start + spanMs).toISOString(),
  };
}

/** A window's estimated capacity (VM-969): `$12`, `$1.50`, `$1.2k`. */
/** Plans the edit dialog offers per provider (VM-970); a login may report another one, which is kept. */
export const PLAN_CHOICES: Record<Account['provider'], string[]> = {
  claude: ['pro', 'max_5x', 'max_20x', 'team', 'enterprise'],
  codex: ['plus', 'pro', 'team', 'business', 'enterprise', 'edu'],
  gemini: [], // API keys only (VM-1155)
  openrouter: [], // API keys only (VM-1313)
};

/** `claude · Max 20x` once the plan is known, else `claude · subscription` / `claude · API key` (VM-970). */
export function accountKindLabel(a: Pick<Account, 'provider' | 'kind' | 'plan'>): string {
  if (a.kind === 'api_key') return `${a.provider} · API key`;
  return `${a.provider} · ${a.plan ? planLabel(a.plan) : 'subscription'}`;
}

export function capacityLabel(usd: number): string {
  if (usd >= 1000) return `$${(usd / 1000).toFixed(1)}k`;
  return usd >= 10 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

/** Pool order (SPEC §9): named in `account_order` first (in that order), then priority, then name. */
export function poolOrder<A extends Pick<Account, 'name' | 'priority'>>(accounts: A[], order: string[]): A[] {
  const rank = (a: A) => {
    const i = order.indexOf(a.name);
    return i < 0 ? order.length : i;
  };
  return [...accounts].sort((a, b) => rank(a) - rank(b) || a.priority - b.priority || a.name.localeCompare(b.name));
}

/** Names after moving `name` one place up (-1) or down (+1); unchanged at the edges. */
export function moveName(names: string[], name: string, dir: -1 | 1): string[] {
  const i = names.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= names.length) return names;
  const out = [...names];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/** `14:05` today, else `Mon 14:05`. */
export function resetLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
}

/**
 * A vault-backed account whose secret is gone (VM-1323, the doctor's `account.<id>` check): runs on it fail, or work only
 * on the nodes with their own login. Null while the secret is there (or the account has none).
 */
export function missingCredential(a: Account): { label: string; tone: Tone; line: string; reason: string } | null {
  if (!a.secret_missing || !a.secret) return null;
  // The visible line fits the narrow State column (the Nodes column names the secret); the tooltip says it all.
  const fix = `store it again with Replace token or \`vibem secret set ${a.secret}\``;
  const n = a.nodes.length;
  return n
    ? {
        label: 'secret missing',
        tone: 'yellow',
        line: `Works only on its ${n} node login${n === 1 ? '' : 's'}.`,
        reason: `Vault secret ${a.secret} not found: ${a.name} works only on the ${n} node${n === 1 ? '' : 's'} it is logged in on; ${fix}.`,
      }
    : {
        label: 'no credential',
        tone: 'red',
        line: 'Vault secret gone: runs fail. Replace token.',
        reason: `Vault secret ${a.secret} not found: runs on ${a.name} fail; ${fix}.`,
      };
}

export function stateTone(state: Account['state']): Tone {
  // DESIGN §4: a limited account is red like the other states that stop work (task 372).
  return state === 'ok' ? 'green' : 'red';
}

/** Tokens of a usage counter set (input + output + cache read/write, like the dashboard). */
export function counterTokens(c: Pick<UsageReport['totals'], 'input' | 'output' | 'cache_read' | 'cache_write'>) {
  return c.input + c.output + c.cache_read + c.cache_write;
}

export interface DayStack {
  /** `YYYY-MM-DD` (UTC, like the API's day buckets). */
  day: string;
  byProvider: Record<string, number>;
  /** Tokens per account id (`''` = no account) from a `group=account` series (VM-740). */
  byAccount: Record<string, number>;
  total: number;
}

/** The last `days` UTC days (oldest first, empty days included) with tokens per provider from a `by=day` series. */
export function dailyStacks(series: UsageReport['series'], days = 14, now = Date.now()): DayStack[] {
  const out: DayStack[] = [];
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const index = new Map<string, DayStack>();
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    const d: DayStack = { day, byProvider: {}, byAccount: {}, total: 0 };
    out.push(d);
    index.set(day, d);
  }
  for (const s of series) {
    const d = index.get(s.bucket.slice(0, 10));
    if (!d) continue;
    const n = counterTokens(s);
    d.byProvider[s.provider] = (d.byProvider[s.provider] ?? 0) + n;
    const key = accountKey(s);
    d.byAccount[key] = (d.byAccount[key] ?? 0) + n;
    d.total += n;
  }
  return out;
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function useAccounts() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    refetchInterval: 60_000,
  });
}

/** Tokens each account used today (one `GET /usage?account=&since=today` per account; usually a handful). */
function useTodayTokens(accounts: Account[] | undefined): Map<string, number | undefined> {
  const since = startOfToday();
  const results = useQueries({
    queries: (accounts ?? []).map((a) => ({
      queryKey: ['usage', 'today', 'account', a.id],
      queryFn: async () =>
        (await api.ops.getUsage({ query: { account: a.id, since, by: 'day' } as never })) as UsageReport,
      refetchInterval: 60_000,
    })),
  });
  return new Map(
    (accounts ?? []).map((a, i) => {
      const t = results[i]?.data?.totals;
      return [a.id, t ? counterTokens(t) : undefined];
    }),
  );
}

function useDailyUsage() {
  return useQuery({
    queryKey: ['usage', 'daily-14', 'account'],
    queryFn: async () =>
      (await api.ops.getUsage({ query: { since: '14d', by: 'day', group: 'account' } as never })) as UsageReport,
    refetchInterval: 300_000,
  });
}

function useGlobalConfig() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.config,
    queryFn: () => api.ops.getConfig({ query: { effective: true } as never }) as Promise<ConfigDocument>,
    staleTime: 30_000,
  });
}

/** The pool card's note on how runs pick an account (VM-968): the order alone, or a strategy with the order for ties. */
export function strategyLabel(strategy: LimitsConfig['account_strategy']): string {
  if (strategy === 'order') return 'in selection order';
  return `${strategy === 'pace' ? 'by weekly pace' : 'balanced by headroom'} · order breaks ties`;
}

function limitsOf(doc: ConfigDocument | undefined): LimitsConfig {
  return ((doc?.effective as { limits?: LimitsConfig } | undefined)?.limits ?? {}) as LimitsConfig;
}

function useConfigPatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { limits: Partial<LimitsConfig>; version: number }) =>
      api.ops.patchConfig({ body: { limits: v.limits } as never }, { ifVersion: v.version }) as Promise<ConfigDocument>,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['config'] });
      void qc.invalidateQueries({ queryKey: ['accounts'] });
    },
  });
}

function patchError(err: unknown): string {
  return err instanceof ApiError && err.code === 'version_conflict'
    ? 'The config changed meanwhile — reloaded, try again.'
    : errorMessage(err);
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

type View = 'limits' | 'logins';

export function AccountsPage() {
  const [params, setParams] = useLiveSearchParams();
  const view: View = params.get('view') === 'logins' ? 'logins' : 'limits';
  const accounts = useAccounts();
  const config = useGlobalConfig();
  const nodes = useNodeList();
  const projects = useProjectMap();
  const patch = useConfigPatch();
  const today = useTodayTokens(accounts.data);
  const now = useLimitResetNow(accounts.data);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<Account | null>(null);
  const addDialog = adding ? <AddAccountDialog onClose={() => setAdding(false)} /> : null;
  const addButton = (
    <Button kind="primary" onClick={() => setAdding(true)}>
      <Plus size={14} aria-hidden="true" /> Account
    </Button>
  );

  if (accounts.error) return <Note tone="red">{errorMessage(accounts.error)}</Note>;
  if (accounts.isPending) return <Note>Loading…</Note>;
  if (accounts.data.length === 0) {
    return (
      <>
        <EmptyState title="No provider account yet">
          <span className="flex flex-col items-center gap-3">
            <span>Add a Claude or Codex account: a vault secret (setup-token, API key) or a login on each node.</span>
            {addButton}
          </span>
        </EmptyState>
        {addDialog}
      </>
    );
  }
  const limits = limitsOf(config.data);
  const pool = poolOrder(accounts.data, limits.account_order ?? []);
  const nodeNames = new Map((nodes.data ?? []).map((n: Node) => [n.id, n.name]));
  const rows = pool.map((a) => ({
    a,
    five: windowUsage(a.usage_windows.five_hour, WINDOW_MS.five_hour, now),
    week: windowUsage(a.usage_windows.weekly, WINDOW_MS.weekly, now),
  }));
  const canMove = config.data !== undefined && !patch.isPending;
  const move = (name: string, dir: -1 | 1) => {
    if (!config.data) return;
    const names = pool.map((a) => a.name);
    const next = moveName(names, name, dir);
    if (next !== names) patch.mutate({ limits: { account_order: next }, version: config.data.version });
  };
  const ctx: RowCtx = {
    nodeNames,
    projects,
    canMove,
    move,
    last: rows.length - 1,
    now,
    today,
    rename: setRenaming,
    roles: (name) => accountRoles(limits, name),
  };

  const providers = new Set(accounts.data.map((a) => a.provider)).size;
  const setView = (v: View) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v === 'limits') next.delete('view');
        else next.set('view', v);
        return next;
      },
      { replace: true },
    );
  };
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-[13px] text-tx2">
          {`pool: ${accounts.data.length} account${accounts.data.length === 1 ? '' : 's'} · ${providers} provider${providers === 1 ? '' : 's'}`}
        </p>
        <span className="flex-1" />
        <Segmented<View>
          label="Accounts view"
          value={view}
          options={['limits', 'logins']}
          labels={{ limits: 'Limits view', logins: 'Logins per node' }}
          onChange={setView}
        />
        {addButton}
      </div>
      {view === 'logins' ? <LoginsMatrix accounts={pool} nodes={nodes.data ?? []} /> : limitsView()}
      {addDialog}
      {renaming ? (
        <EditAccountDialog
          account={renaming}
          others={accounts.data.filter((a) => a.id !== renaming.id)}
          onClose={() => setRenaming(null)}
        />
      ) : null}
    </div>
  );

  function limitsView() {
    return (
      <>
        <Card>
          <CardHeader
            title="Account pool"
            right={
              <Link
                className="text-[12px] text-blue hover:underline"
                to="/settings?setting=limits.account_strategy"
                title="How a run picks among its usable accounts (Settings › Limits)"
              >
                {strategyLabel(limits.account_strategy)}
              </Link>
            }
          />
          {patch.error ? <Note tone="red">{patchError(patch.error)}</Note> : null}
          <div className="max-md:hidden">
            <table className="w-full table-fixed text-left text-[13px]">
              <thead className="text-[12px] text-tx3">
                <tr className="border-b border-bd">
                  {/* Rank + two 28 px arrows + padding (task 416: 84 px let the arrows overflow into Account). */}
                  <th className="w-[112px] py-2 pr-2 pl-4 font-normal">#</th>
                  <th className="px-2 py-2 font-normal">Account</th>
                  {/* Room for 'health not checked' (120 px) beside the switch (VM-1324: 104 px let it run into the meters). */}
                  <th className="w-[136px] px-2 py-2 font-normal">State</th>
                  {/* Narrower meters leave the Account column room for 'claude · subscription' at 1280 (task 401). */}
                  <th className="w-[15%] px-2 py-2 font-normal">5 h window</th>
                  <th className="w-[15%] px-2 py-2 font-normal">Weekly</th>
                  <th className="w-[15%] px-2 py-2 font-normal">Nodes</th>
                  <th className="w-[6%] px-2 py-2 font-normal">Projects</th>
                  <th className="w-[72px] px-4 py-2 text-right font-normal">Today</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd">
                {rows.map((r, i) => (
                  <AccountRow key={r.a.id} {...r} index={i} ctx={ctx} />
                ))}
              </tbody>
            </table>
          </div>
          <ul className="divide-y divide-bd md:hidden">
            {rows.map((r, i) => (
              <AccountCard key={r.a.id} {...r} index={i} ctx={ctx} />
            ))}
          </ul>
        </Card>
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-[1_1_360px]">
            <OnLimitCard doc={config.data} loading={config.isPending} error={config.error} />
          </div>
          <div className="min-w-0 flex-[2_1_520px]">
            <DailyTokens accounts={accounts.data ?? []} />
          </div>
        </div>
      </>
    );
  }
}

type Win = ReturnType<typeof windowUsage>;
type RowCtx = {
  nodeNames: Map<string, string>;
  projects: ReturnType<typeof useProjectMap>;
  canMove: boolean;
  move: (name: string, dir: -1 | 1) => void;
  last: number;
  now: number;
  today: Map<string, number | undefined>;
  rename: (a: Account) => void;
  /** The account's roles (VM-503). */
  roles: (name: string) => { modes: string[]; reserved: boolean };
};
type RowProps = { a: Account; five: Win; week: Win; index: number; ctx: RowCtx };

function Rank({ index }: { index: number }) {
  return <span className="w-5 shrink-0 font-mono text-[12px] text-tx3">{index + 1}</span>;
}

/** Up/down arrows of the pool order; 44 px tap targets with a visible outline on phones (task 349). */
function OrderButtons({ a, index, ctx, rank = true }: Pick<RowProps, 'a' | 'index' | 'ctx'> & { rank?: boolean }) {
  const cls =
    'inline-flex size-7 items-center justify-center rounded text-tx2 hover:bg-s3 disabled:opacity-30 max-md:size-11 max-md:rounded-md max-md:border max-md:border-bd max-md:bg-s1';
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 max-md:gap-1.5">
      {rank ? <Rank index={index} /> : null}
      <button
        type="button"
        className={cls}
        aria-label={`Move ${a.name} up`}
        disabled={!ctx.canMove || index === 0}
        onClick={() => ctx.move(a.name, -1)}
      >
        <ArrowUp size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={cls}
        aria-label={`Move ${a.name} down`}
        disabled={!ctx.canMove || index === ctx.last}
        onClick={() => ctx.move(a.name, 1)}
      >
        <ArrowDown size={16} aria-hidden="true" />
      </button>
    </span>
  );
}

function WindowBar({
  w,
  p,
  capacity,
  label,
  now,
  color,
}: {
  w: Win;
  p: ReturnType<typeof providerWindow>;
  /** Estimated cost the whole window holds (VM-969): our cost in it / the provider's share; null = not known yet. */
  capacity: number | null;
  label: string;
  now: number;
  /** The account's palette index (task VM-348): the bar's colour; a high share colours the percentage instead. */
  color: number;
}) {
  // Task 528: the bar is the provider-reported, account-wide share; VibeMachine's own tokens are secondary info.
  const pct = p?.pct ?? 0;
  const fill = accountColor(color);
  const level = pct >= 90 ? 'font-semibold text-red' : pct >= 70 ? 'font-semibold text-yellow' : 'text-tx';
  const reset = p ? (p.resetAt ? `resets ${resetLabel(p.resetAt, now)}` : p.stale ? 'reset since report' : '') : '';
  return (
    <div className="min-w-0">
      {/* The reset time wraps under the share instead of being cut off in a narrow column (task 410). */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
        <span className={`font-mono ${p ? level : 'text-tx3'}`}>{p ? `${pct}%` : 'unknown'}</span>
        <span className="whitespace-nowrap text-tx3">{reset}</span>
      </div>
      <span
        className="mt-1 block h-1.5 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={p ? `${label}: ${pct}% used` : `${label}: unknown`}
        aria-valuenow={p ? pct : undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {p ? <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: fill }} /> : null}
      </span>
      {/* Two lines, no separator left dangling at a wrap; only the number in mono (VM-433). */}
      <div className="mt-0.5 text-[11px] break-words text-tx3">
        {p ? `from provider · ${ageLabel(p.updatedAt, now)}` : 'updates after the first use'}
      </div>
      <div className="text-[11px] text-tx3">
        <span className="font-mono">{tokens(w.tokens)}</span> tok via VibeMachine
      </div>
      {capacity !== null ? (
        <div
          className="text-[11px] text-tx3"
          title="Estimated from VibeMachine's cost in this window and the provider's share"
        >
          holds about <span className="font-mono">{capacityLabel(capacity)}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Dims a switched-off account's cells (VM-739); the State cell with the switch stays clear. */
const offCls = (a: Account) => (a.enabled === false ? 'opacity-55' : '');

/**
 * The owner's on/off switch of an account (VM-739): off = placement skips it, sessions already using it finish. The
 * answer carries the stored account, so the list updates without a refetch.
 */
function EnabledSwitch({ a }: { a: Account }) {
  const qc = useQueryClient();
  const set = useMutation({
    mutationFn: (enabled: boolean) =>
      api.ops.updateAccount({ params: { id: a.id }, body: { enabled } }, { ifVersion: a.version }) as Promise<Account>,
    onSuccess: (updated) =>
      qc.setQueryData<Account[]>(ACCOUNTS_KEYS.list, (list) => list?.map((x) => (x.id === updated.id ? updated : x))),
    onError: () => void qc.invalidateQueries({ queryKey: ACCOUNTS_KEYS.list }),
  });
  const on = a.enabled !== false;
  return (
    <span title={on ? 'On: runs may use it' : 'Off: no new run uses it'} className="inline-flex">
      <Toggle
        on={on}
        label={`${a.name} ${on ? 'on' : 'off'}`}
        disabled={set.isPending}
        onChange={(on) => set.mutate(on)}
      />
    </span>
  );
}

function AccountState({ a, now }: { a: Account; now: number }) {
  const state = shownState(a, now);
  const missing = missingCredential(a);
  // The stored reset or the provider's full window, whichever is later (VM-738).
  const until = limitedUntil(a, now);
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <EnabledSwitch a={a} />
        {a.enabled !== false ? null : (
          <Pill tone="tx3" title="Switched off: no new run uses this account">
            disabled
          </Pill>
        )}
        {/* A missing vault credential replaces a green `ok` (VM-1323): the state alone said nothing was wrong. */}
        {missing && state === 'ok' ? null : (
          <Pill tone={stateTone(state)} title={a.state_reason ?? undefined}>
            {state}
          </Pill>
        )}
        {missing ? (
          <Pill tone={missing.tone} title={missing.reason}>
            {missing.label}
          </Pill>
        ) : null}
      </div>
      {missing ? (
        <div
          title={missing.reason}
          className={`mt-0.5 line-clamp-3 text-[11px] [overflow-wrap:anywhere] ${missing.tone === 'red' ? 'text-red' : 'text-tx2'}`}
        >
          {missing.line}
        </div>
      ) : null}
      {state === 'limited' && until && (
        <div className="mt-0.5 truncate text-[11px] text-tx3">until {resetLabel(until, now)}</div>
      )}
      {a.state_reason && state !== 'ok' && (
        <div className="mt-0.5 line-clamp-2 text-[11px] text-tx3" title={a.state_reason}>
          {a.state_reason}
        </div>
      )}
      {/* The account as an AI integration (VM-824): its health and a Test. */}
      <AccountIntegration id={a.id} name={a.name} />
    </div>
  );
}

function NodeList({ a, ctx }: { a: Account; ctx: RowCtx }) {
  if (a.secret)
    return (
      <span className="block min-w-0 text-[12px] text-tx3">
        {a.secret_missing ? 'vault · secret missing' : 'vault · all nodes'}
        {/* The whole name, wrapped at any point if it must (VM-433: 'CLAUDE_SETUP_TOK…' at 1280). */}
        <span className="block font-mono text-[11px] [overflow-wrap:anywhere]" title={a.secret}>
          {a.secret}
        </span>
      </span>
    );
  if (a.nodes.length === 0) return <span className="text-[12px] text-tx3">not logged in</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {a.nodes.map((id) => {
        const invalid = a.node_states[id]?.state === 'invalid';
        return (
          <Pill
            key={id}
            tone={invalid ? 'red' : 'tx2'}
            title={invalid ? (a.node_states[id]?.reason ?? 'invalid') : undefined}
          >
            {ctx.nodeNames.get(id) ?? id.slice(-6)}
            {invalid ? ' ✕' : ''}
          </Pill>
        );
      })}
    </span>
  );
}

function ProjectList({ a, ctx }: { a: Account; ctx: RowCtx }) {
  if (a.allowed_projects.length === 0) return <span className="text-[12px] text-tx3">all</span>;
  return (
    <span className="line-clamp-2 text-[12px] text-tx2">
      {a.allowed_projects.map((id) => ctx.projects.get(id)?.name ?? id.slice(-6)).join(', ')}
    </span>
  );
}

function AccountName({ a, ctx }: { a: Account; ctx: RowCtx }) {
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <AccountLabel name={a.name} color={a.color} className="font-[650]" />
        <button
          type="button"
          className="grid size-6 shrink-0 place-items-center rounded text-tx3 hover:bg-s2 hover:text-tx max-md:size-9"
          aria-label={`Edit ${a.name}`}
          title="Name and colour"
          onClick={() => ctx.rename(a)}
        >
          <Pencil size={13} aria-hidden="true" />
        </button>
      </div>
      <div
        className="truncate font-mono text-[11px] text-tx3"
        title={
          a.plan
            ? `Subscription plan ${planLabel(a.plan)}, ${a.plan_source === 'owner' ? 'set by you' : 'read from its login'}`
            : undefined
        }
      >
        {accountKindLabel(a)}
      </div>
      <AccountRoles a={a} ctx={ctx} />
    </div>
  );
}

/** Role chips (VM-503): the modes that list the account under Settings › Limits, reserved marked. */
function AccountRoles({ a, ctx }: { a: Account; ctx: RowCtx }) {
  const { modes, reserved } = ctx.roles(a.name);
  if (modes.length === 0 && !reserved) return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap gap-1" aria-label={`Roles of ${a.name}`}>
      {reserved ? (
        <Pill
          tone="yellow"
          title={
            modes.length
              ? `Reserved: only ${modes.map((m) => ROLE_LABEL[m]).join(', ')} runs use it`
              : 'Reserved, but no mode lists it: no run uses it'
          }
        >
          reserved
        </Pill>
      ) : null}
      {modes.map((m) => (
        <Pill key={m} tone="blue" title={`${ROLE_LABEL[m]} runs use it (limits.accounts.${m})`}>
          {ROLE_LABEL[m]}
        </Pill>
      ))}
    </div>
  );
}

/** Text of a refresh outcome under the account (task 541). */
export function refreshOutcome(r: Pick<AccountRefreshResult, 'status' | 'reason' | 'node_name' | 'windows'>): string {
  if (r.status !== 'ok') return `Refresh failed on ${r.node_name}: ${r.reason ?? 'unknown error'}`;
  return r.windows.length
    ? `Refreshed on ${r.node_name}`
    : `Refreshed on ${r.node_name} — the provider reported no limit windows`;
}

/**
 * "Refresh limits" (task 541): after a confirm, one tiny provider call on a node whose reported windows replace the
 * bars; the outcome stays under the account until the next refresh.
 */
function RefreshLimits({ a, now }: { a: Account; now: number }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [relogin, setRelogin] = useState(false);
  const refresh = useMutation({
    mutationFn: () => api.ops.refreshAccountLimits({ params: { id: a.id }, body: {} }) as Promise<AccountRefreshResult>,
    // The answer carries the stored account: no refetch needed.
    onSuccess: (r) => {
      qc.setQueryData<Account[]>(ACCOUNTS_KEYS.list, (list) =>
        list?.map((x) => (x.id === r.account.id ? r.account : x)),
      );
    },
    onSettled: () => setConfirm(false),
  });
  const model = a.provider === 'codex' ? 'gpt-6-luna' : 'Haiku';
  const outcome = refresh.data ? refreshOutcome(refresh.data) : refresh.error ? errorMessage(refresh.error) : null;
  const failed = !!refresh.error || refresh.data?.status === 'failed';
  return (
    <div className="mt-1 min-w-0">
      <div className="flex flex-wrap items-center gap-x-3">
        <button
          type="button"
          onClick={() => setConfirm(true)}
          disabled={refresh.isPending}
          aria-label={`Refresh limits of ${a.name}`}
          className="inline-flex min-h-7 items-center gap-1 rounded text-[12px] text-tx2 hover:text-tx disabled:opacity-60 max-md:min-h-11"
        >
          <RefreshCw size={12} aria-hidden="true" className={refresh.isPending ? 'animate-spin' : ''} />
          {refresh.isPending ? 'Asking the provider…' : 'Refresh limits'}
        </button>
        {a.secret ? (
          <button
            type="button"
            onClick={() => setRelogin(true)}
            aria-label={`${a.state === 'invalid' ? 'Re-login' : 'Replace the credential of'} ${a.name}`}
            className={`inline-flex min-h-7 items-center gap-1 rounded text-[12px] hover:text-tx max-md:min-h-11 ${
              a.state === 'invalid' ? 'font-semibold text-red' : 'text-tx2'
            }`}
          >
            <KeyRound size={12} aria-hidden="true" />
            {a.state === 'invalid' ? 'Re-login' : 'Replace token'}
          </button>
        ) : null}
      </div>
      {relogin ? <CredentialDialog account={a} onClose={() => setRelogin(false)} /> : null}
      {outcome && !refresh.isPending ? (
        <p className={`text-[11px] break-words ${failed ? 'text-red' : 'text-tx3'}`} aria-live="polite">
          {outcome}
          {refresh.data?.status === 'ok' && a.provider_limits
            ? ` · ${ageLabel(a.provider_limits.updated_at, now)}`
            : ''}
        </p>
      ) : null}
      {confirm ? (
        <Dialog
          title={`Refresh limits of ${a.name}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="primary" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
                {refresh.isPending ? 'Asking…' : 'Refresh'}
              </Button>
            </>
          }
        >
          VibeMachine makes one tiny call with this account ({model}, low effort, &ldquo;reply OK&rdquo;) on a node and
          shows the limits the provider reports. It uses a very small part of the account&rsquo;s limit
          {a.secret ? '.' : '; the account must not be busy in a session on that node.'}
        </Dialog>
      ) : null}
    </div>
  );
}

function AccountRow({ a, five, week, index, ctx }: RowProps) {
  return (
    <tr className="align-top">
      <td className="py-2.5 pr-2 pl-4">
        <OrderButtons a={a} index={index} ctx={ctx} />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <AccountName a={a} ctx={ctx} />
        <RefreshLimits a={a} now={ctx.now} />
      </td>
      <td className="px-2 py-2.5">
        <AccountState a={a} now={ctx.now} />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <WindowBar
          w={five}
          p={providerWindow(a, 'five', ctx.now)}
          capacity={windowCapacity(a, 'five_hour', ctx.now)}
          label={`${a.name} 5 h window`}
          now={ctx.now}
          color={a.color}
        />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <WindowBar
          w={week}
          p={providerWindow(a, 'week', ctx.now)}
          capacity={windowCapacity(a, 'weekly', ctx.now)}
          label={`${a.name} weekly window`}
          now={ctx.now}
          color={a.color}
        />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <NodeList a={a} ctx={ctx} />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <ProjectList a={a} ctx={ctx} />
      </td>
      <td className={`px-4 py-2.5 text-right font-mono text-[12px] ${offCls(a)}`} title="Tokens used today">
        {tokens(ctx.today.get(a.id))}
      </td>
    </tr>
  );
}

function AccountCard({ a, five, week, index, ctx }: RowProps) {
  const line = (label: string, v: ReactNode) => (
    <div className="flex min-w-0 items-start gap-2 text-[12px]">
      <span className="w-16 shrink-0 text-tx3">{label}</span>
      <div className="min-w-0 flex-1">{v}</div>
    </div>
  );
  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      {/* Rank, name and the order arrows share the top row (task 349); the state sits under the name. */}
      <div className="flex min-w-0 items-start gap-2">
        {/* As tall as the name row (its 36 px edit button), so the number sits on the name's line (VM-433). */}
        <span className="flex h-9 items-center">
          <Rank index={index} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className={offCls(a)}>
            <AccountName a={a} ctx={ctx} />
          </div>
          <AccountState a={a} now={ctx.now} />
        </div>
        <OrderButtons a={a} index={index} ctx={ctx} rank={false} />
      </div>
      <div className={`flex flex-col gap-2 ${offCls(a)}`}>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="text-[11px] text-tx3">5 h</div>
            <WindowBar
              w={five}
              p={providerWindow(a, 'five', ctx.now)}
              capacity={windowCapacity(a, 'five_hour', ctx.now)}
              label={`${a.name} 5 h window`}
              now={ctx.now}
              color={a.color}
            />
          </div>
          <div>
            <div className="text-[11px] text-tx3">Weekly</div>
            <WindowBar
              w={week}
              p={providerWindow(a, 'week', ctx.now)}
              capacity={windowCapacity(a, 'weekly', ctx.now)}
              label={`${a.name} weekly window`}
              now={ctx.now}
              color={a.color}
            />
          </div>
        </div>
        <RefreshLimits a={a} now={ctx.now} />
        {line('Nodes', <NodeList a={a} ctx={ctx} />)}
        {line('Projects', <ProjectList a={a} ctx={ctx} />)}
        {line('Today', <span className="font-mono">{`${tokens(ctx.today.get(a.id))} tok`}</span>)}
      </div>
    </li>
  );
}

/** "Tokens per day · 14 days", stacked per account in the accounts' own colours (VM-740; artboard Accounts). */
function DailyTokens({ accounts }: { accounts: Account[] }) {
  const usage = useDailyUsage();
  const stacks = usage.data ? dailyStacks(usage.data.series) : [];
  const series = accountSeries(
    stacks.flatMap((d) => Object.keys(d.byAccount)),
    accounts,
  );
  const max = Math.max(1, ...stacks.map((d) => d.total));
  const total = stacks.reduce((s, d) => s + d.total, 0);
  const label = (day: string) =>
    new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
  return (
    <Card>
      <CardHeader title="Tokens per day · 14 days" />
      {usage.error ? (
        <Note tone="red">{errorMessage(usage.error)}</Note>
      ) : !usage.data ? (
        <Note>Loading…</Note>
      ) : total === 0 ? (
        <Note>No token usage in the last 14 days.</Note>
      ) : (
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <div
            className="flex h-[150px] items-end gap-1.5 max-md:gap-1"
            role="img"
            aria-label={`Daily tokens per account (${series.map((s) => s.label).join(', ')}), last 14 days: ${tokens(total)} in total`}
          >
            {stacks.map((d) => (
              <div
                key={d.day}
                className="flex h-full min-w-0 flex-1 flex-col justify-end gap-px"
                title={`${label(d.day)}: ${tokens(d.total)}${series
                  .filter((s) => d.byAccount[s.key])
                  .map((s) => ` · ${s.label} ${tokens(d.byAccount[s.key]!)}`)
                  .join('')}`}
              >
                {[...series].reverse().map((s) =>
                  d.byAccount[s.key] ? (
                    <span
                      key={s.key || 'none'}
                      data-account={s.key}
                      className="block first:rounded-t-[2px]"
                      style={{
                        height: `${(d.byAccount[s.key]! / max) * 100}%`,
                        minHeight: 2,
                        background: s.color,
                      }}
                    />
                  ) : null,
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-between font-mono text-[11px] text-tx3">
            <span>{label(stacks[0]!.day)}</span>
            <span>{label(stacks[Math.floor(stacks.length / 2)]!.day)}</span>
            <span>{label(stacks.at(-1)!.day)}</span>
          </div>
          <div className="pt-1 text-[12px] text-tx2">
            <AccountLegend series={series} />
          </div>
        </div>
      )}
    </Card>
  );
}

const POLICY_TEXT: Record<OnLimit, string> = {
  wait: 'Runs wait for the next account reset.',
  fallback: 'Runs switch to the fallback provider of their mode.',
  ask: 'An inbox item asks you whether to wait or fall back.',
};

function OnLimitCard({ doc, loading, error }: { doc: ConfigDocument | undefined; loading: boolean; error: unknown }) {
  const patch = useConfigPatch();
  const limits = limitsOf(doc);
  const fallback = Object.entries(limits.fallback ?? {});
  return (
    <Card>
      <CardHeader
        title={<span className="whitespace-normal">When an account hits its limit</span>}
        right={<span className="font-mono">limits.on_limit</span>}
      />
      {error ? (
        <Note tone="red">{errorMessage(error)}</Note>
      ) : loading || !doc ? (
        <Note>Loading…</Note>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              label="On-limit policy"
              value={limits.on_limit}
              options={ON_LIMIT}
              disabled={patch.isPending}
              onChange={(on_limit) => patch.mutate({ limits: { on_limit }, version: doc.version })}
            />
            {limits.on_limit && <span className="text-tx2">{POLICY_TEXT[limits.on_limit]}</span>}
          </div>
          {patch.error ? <p className="text-[12px] text-red">{patchError(patch.error)}</p> : null}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12px]">
            <dt className="text-tx3">Fallback</dt>
            <dd className="font-mono text-tx2">
              {fallback.length ? (
                <ul className="flex flex-wrap gap-x-3 gap-y-0.5" aria-label="Fallback per mode">
                  {fallback.map(([m, p]) => (
                    <li key={m} className="whitespace-nowrap">{`${m} → ${p}`}</li>
                  ))}
                </ul>
              ) : (
                '—'
              )}
            </dd>
            <dt className="text-tx3">Wait</dt>
            <dd className="font-mono text-tx2">
              {limits.wait?.max_hours !== undefined
                ? `up to ${limits.wait.max_hours} h, then ${limits.wait.then ?? 'ask'}`
                : '—'}
            </dd>
          </dl>
          <p className="text-[12px] text-tx3">
            Global setting; projects may override it in their settings. The pool order above is saved as{' '}
            <span className="font-mono">limits.account_order</span>.
          </p>
        </div>
      )}
    </Card>
  );
}

const nameField =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx hover:border-tx3 max-md:h-11';

/**
 * Edits an account's name and colour. A rename (task VM-46): runs, projects and usage keep it (they use its id); the
 * master moves the name in `limits.account_order` of every config layer, audits `account.renamed`, and the CLI still
 * accepts the old name. The colour (task VM-348): one of the 64 palette swatches; others' colours are marked.
 */
function EditAccountDialog({ account, others, onClose }: { account: Account; others: Account[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(account.name);
  const [color, setColor] = useState(account.color);
  // '' = from the login (the provider's plan); otherwise the owner's choice (VM-970).
  const ownerPlan = account.plan_source === 'owner' ? (account.plan ?? '') : '';
  const [plan, setPlan] = useState(ownerPlan);
  const next = name.trim();
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateAccount(
        {
          params: { id: account.id },
          body: {
            ...(next !== account.name ? { name: next } : {}),
            ...(color !== account.color ? { color } : {}),
            ...(plan !== ownerPlan ? { plan: plan || null } : {}),
          },
        },
        { ifVersion: account.version },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['config'] });
      onClose();
    },
  });
  const taken = next !== account.name && others.some((o) => o.name === next);
  const valid = next.length > 0; // like Add account: any non-empty name, unique
  const ok = valid && !taken && (next !== account.name || color !== account.color || plan !== ownerPlan);
  const loginPlan = account.plan_source === 'provider' && account.plan ? planLabel(account.plan) : null;
  const choices = [...new Set([...PLAN_CHOICES[account.provider], ...(ownerPlan ? [ownerPlan] : [])])];
  const usedBy = new Map<number, string[]>();
  for (const o of others) usedBy.set(o.color, [...(usedBy.get(o.color) ?? []), o.name]);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      title={`Edit ${account.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          Name
          <input
            className={nameField}
            value={name}
            autoFocus
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={next !== '' && (!valid || taken)}
          />
          {taken ? <span className="text-red">Another account has this name.</span> : null}
        </label>
        {next !== account.name ? (
          <p className="text-[12px] text-tx2">
            Runs, projects and usage keep the account; the pool order follows the new name. The CLI accepts the old name
            for a while, with a hint.
          </p>
        ) : null}
        <div className="flex flex-col gap-1.5 text-[12px] text-tx2">
          <span className="flex min-w-0 items-center gap-2">
            Colour
            <span className="min-w-0 text-tx">
              <AccountLabel name={next || account.name} color={color} />
            </span>
          </span>
          <AccountColorPicker value={color} onChange={setColor} usedBy={usedBy} />
          <span className="text-tx3">
            Shown beside the name on runs, limits and usage. A dot marks colours other accounts use.
          </span>
        </div>
        {account.kind === 'subscription' ? (
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Plan
            <select className={nameField} value={plan} onChange={(e) => setPlan(e.target.value)}>
              <option value="">{loginPlan ? `From its login (${loginPlan})` : 'From its login (not read yet)'}</option>
              {choices.map((p) => (
                <option key={p} value={p}>
                  {planLabel(p)}
                </option>
              ))}
            </select>
            <span className="text-tx3">
              Until usage has been measured, the account choice assumes a plan's nominal size (Max 5x holds 5 times
              Pro).
            </span>
          </label>
        ) : null}
        {save.error ? <p className="text-[13px] text-red">{errorMessage(save.error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
