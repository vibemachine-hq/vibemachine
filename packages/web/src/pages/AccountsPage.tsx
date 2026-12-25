/**
 * Accounts (task 71, DESIGN §5 `Accounts`): the provider account pool in selection order — state, 5 h and weekly
 * windows with reset times (an elapsed window counts as empty), limited-until, nodes where logged in, allowed
 * projects — and the on-limit policy card.
 *
 * Pool order is what placement uses (SPEC §9, VM-1728): the account's priority (lower first), then name; of usable
 * accounts with the same priority a run takes the one with the most headroom. Up/down renumbers the priorities in the
 * new order (PATCH /accounts/:id with If-Match, only those that change); the edit dialog sets one directly (equal
 * priorities share the work). The on-limit segmented writes `limits.on_limit` (PATCH /config with If-Match). Keys: `['accounts', …]` for accounts, `['config', …]`
 * for the global config document (so `account.*` / `config.*` live events refresh them).
 *
 * The pool is a table where its card is wide enough for every column, else a list of cards (VM-2781: the card's own width
 * decides, the open sidebar takes 230 px of the window). Everything to do with an account sits in its ⋮ menu.
 *
 * Simple mode (VM-2205, research VM-2180 E §2): no pool line, Logins per node switch, choice note, token figures, Nodes /
 * Projects / Today columns or raw config keys; a node login gone
 * invalid shows in State ("login invalid on 1 machine", the Nodes column being gone) with a Re-login per machine under
 * the account's name (VM-2506); the on-limit details, its layering
 * note and the tokens chart are on demand or expert only.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  accountUnchecked,
  planLabel,
  windowCapacity,
  type Account,
  type AccountLoginCheckResult,
  type AccountRefreshResult,
  type ConfigDocument,
  type Integration,
  type Node,
  type SessionMode,
  type UsageReport,
  type UsageWindow,
} from '@vibem/shared';
import { ArrowDown, ArrowUp, KeyRound } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { EntityLink } from '../ui/EntityLink.js';
import { holdInView } from '../ui/scroll.js';
import { ApiError, api, conflictVersion, errorMessage } from '../lib/api.js';
import { AccountColorField, AccountLabel, accountColor } from '../ui/accountColors.js';
import { clock, tokens } from '../ui/format.js';
import {
  Card,
  CardHeader,
  EmptyState,
  ErrorLine,
  Note,
  Pill,
  RefreshError,
  type Tone,
  QueryLoadError,
} from '../ui/kit.js';
import { useProjectMap } from '../ui/projects.js';
import { AccountLegend, accountKey, accountSeries } from '../ui/usageAccounts.js';
import { CredentialDialog, accountError } from './AccountAdd.js';
import { DeviceLoginDialog, loginCheckOutcome, LoginsMatrix } from './AccountLogins.js';
import { markedInvalid, MarkWorkingDialog } from './MarkWorkingDialog.js';
import { AccountHealth, AccountTestResult, useAccountTest } from './integrations/AccountIntegration.js';
import { INTEGRATIONS_KEY, useIntegrations } from './integrations/query.js';
import {
  AccountLimit,
  choiceWarning,
  limitOf,
  storedModes,
  unservedModes,
  unservedText,
  UseForField,
} from './AccountModes.js';
import { NOT_ALLOWED } from './settings/CheckAction.js';
import { useMe } from '../auth/AuthGate.js';
import { RowMenu, type RowMenuItem } from './automations/AutomationRow.js';
import { SecretName } from '../ui/SecretName.js';
import { ExpertOnly, OnDemand, PLAIN_ON_LIMIT, useKitMode } from '../ui/simple.js';
import { Button, Dialog, Segmented, Toggle } from './controls.js';
import { startOfToday } from './DashboardPage.js';
import { ageLabel, limitedUntil, providerWindow, shownState, useLimitResetNow } from '../ui/limits.js';
import { useNodeList } from './NodesPage.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { useSharedMutation } from '../ui/sharedMutation.js';

export const ACCOUNTS_KEYS = {
  list: ['accounts', 'list'] as const,
  /** The global config document (overrides + effective), for the on-limit policy. */
  config: ['config', 'global-doc'] as const,
};

export const ON_LIMIT = ['wait', 'fallback', 'ask'] as const;
export type OnLimit = (typeof ON_LIMIT)[number];

export const WINDOW_MS = { five_hour: 5 * 3_600_000, weekly: 7 * 86_400_000 } as const;

type LimitsConfig = {
  on_limit?: OnLimit;
  wait?: { max_hours?: number; then?: string };
};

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

/** Pool order (SPEC §9, VM-1728): priority (lower first), then name — the order the master lists them in. */
export function poolOrder<A extends Pick<Account, 'name' | 'priority'>>(accounts: A[]): A[] {
  return [...accounts].sort((a, b) => a.priority - b.priority || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The place of each account in the pool (VM-2084): 1 for the lowest priority, the next distinct priority 2, and so on.
 * Equal priorities share a place (of those the pool takes the one with the most headroom), gaps (0, 5) do not show.
 * The Accounts pool and the Account priority card of Settings › Limits both number accounts by it.
 */
export function priorityRanks<A extends Pick<Account, 'id' | 'priority'>>(accounts: A[]): Map<string, number> {
  const places = [...new Set(accounts.map((a) => a.priority))].sort((a, b) => a - b);
  return new Map(accounts.map((a) => [a.id, places.indexOf(a.priority) + 1]));
}

/** The hover text of a place: the stored priority and, for a shared place, how the pool picks. */
export function rankTitle(priority: number, shared: boolean): string {
  return `priority ${priority}${shared ? ' · same place as another account: the one with the most headroom goes first' : ''}`;
}

/**
 * The priority changes of moving `name` one place up (-1) or down (+1) in the pool (VM-1728): every account gets its
 * new position as priority, only the ones whose priority changes are listed. Empty at the edges.
 */
export function priorityMoves<A extends Pick<Account, 'name' | 'priority'>>(
  pool: A[],
  name: string,
  dir: -1 | 1,
): { account: A; priority: number }[] {
  const names = pool.map((a) => a.name);
  const next = moveName(names, name, dir);
  if (next === names) return [];
  return next.flatMap((n, i) => {
    const account = pool.find((a) => a.name === n)!;
    return account.priority === i ? [] : [{ account, priority: i }];
  });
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
  const time = clock(iso);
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
  const fix = 'store it again with Replace token';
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

/**
 * The nodes where the account's own login is invalid (VM-2205): simple mode has no Nodes column, so State says
 * "login invalid on N machines" instead. Vault-backed accounts have no node logins of their own to count.
 */
export function invalidLogins(a: Pick<Account, 'nodes' | 'node_states'>): number {
  return invalidLoginNodes(a).length;
}

function invalidLoginNodes(a: Pick<Account, 'nodes' | 'node_states'>): string[] {
  return a.nodes.filter((id) => a.node_states[id]?.state === 'invalid');
}

/** State's line for {@link invalidLogins}; null when every login is fine. */
export function invalidLoginsLabel(n: number): string | null {
  return n > 0 ? `login invalid on ${n} machine${n === 1 ? '' : 's'}` : null;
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

/** The pool card's note on how runs pick an account (VM-1728). */
export const CHOICE_LABEL = 'by priority, then headroom';

function limitsOf(doc: ConfigDocument | undefined): LimitsConfig {
  return ((doc?.effective as { limits?: LimitsConfig } | undefined)?.limits ?? {}) as LimitsConfig;
}

function useConfigPatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { limits: Partial<LimitsConfig>; version: number }) =>
      api.ops.patchConfig({ body: { limits: v.limits } as never }, { ifVersion: v.version }) as Promise<ConfigDocument>,
    // Pending until the config is reloaded: the next patch needs its version (VM-2531).
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      return qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
}

/** Renumbers account priorities (VM-1728): one PATCH per changed account, in order; the list reloads after. */
function useReorder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (moves: { account: Account; priority: number }[]) => {
      for (const m of moves) {
        await api.ops.updateAccount(
          { params: { id: m.account.id }, body: { priority: m.priority } },
          { ifVersion: m.account.version },
        );
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['accounts'] }),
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
  const simple = useKitMode() === 'simple';
  const view: View = params.get('view') === 'logins' ? 'logins' : 'limits';
  const accounts = useAccounts();
  const config = useGlobalConfig();
  const nodes = useNodeList();
  const projects = useProjectMap();
  const reorder = useReorder();
  // Simple mode has no Today column: no per-account usage requests (VM-2205).
  const today = useTodayTokens(simple ? undefined : accounts.data);
  const now = useLimitResetNow(accounts.data);
  const integrations = useIntegrations();
  // `?account=<id>` (VM-2159, where entity links point): that account is marked and scrolled into view.
  const focus = view === 'limits' ? params.get('account') : null;
  const loaded = accounts.data !== undefined;
  useEffect(() => {
    if (!focus || !loaded) return;
    const els = document.querySelectorAll<HTMLElement>(`[data-account-id="${CSS.escape(focus)}"]`);
    const el = [...els].find((e) => e.offsetParent !== null);
    if (!el) return;
    // As a settings deep link (VM-1374): held in view while the cards below load, and a short flash.
    const release = holdInView(el, { block: 'center' });
    el.classList.remove('vm-flash');
    void el.offsetWidth;
    el.classList.add('vm-flash');
    return release;
  }, [focus, loaded]);
  const [renaming, setRenaming] = useState<Account | null>(null);
  // A failed refresh keeps the last list, with its open dialogs (VM-2568).
  if (accounts.isPending) return <Note>Loading…</Note>;
  if (!accounts.data) return <QueryLoadError what="the accounts" q={accounts} />;
  const stale = (
    <RefreshError
      what="the accounts"
      error={accounts.error}
      retrying={accounts.isFetching}
      onRetry={() => void accounts.refetch()}
    />
  );
  if (accounts.data.length === 0) {
    return (
      <>
        {stale}
        <EmptyState title="No provider account yet">
          Add a Claude or Codex account: a vault secret (setup-token, API key) or a login on each node.
        </EmptyState>
      </>
    );
  }
  const pool = poolOrder(accounts.data);
  const nodeNames = new Map((nodes.data ?? []).map((n: Node) => [n.id, n.name]));
  const rows = pool.map((a) => ({
    a,
    five: windowUsage(a.usage_windows.five_hour, WINDOW_MS.five_hour, now),
    week: windowUsage(a.usage_windows.weekly, WINDOW_MS.weekly, now),
  }));
  const canMove = !reorder.isPending;
  const move = (name: string, dir: -1 | 1) => {
    const moves = priorityMoves(pool, name, dir);
    if (moves.length) reorder.mutate(moves);
  };
  const ctx: RowCtx = {
    focus,
    nodes: nodes.data ?? [],
    nodeNames,
    projects,
    canMove,
    move,
    last: rows.length - 1,
    now,
    today,
    rename: setRenaming,
    ranks: priorityRanks(pool),
    simple,
  };

  const unserved = unservedText(unservedModes(pool, integrations.data));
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
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-4">
      {stale}
      <div className="flex flex-wrap items-center gap-3">
        <ExpertOnly>
          <p className="text-[13px] text-tx2">
            {`pool: ${accounts.data.length} account${accounts.data.length === 1 ? '' : 's'} · ${providers} provider${providers === 1 ? '' : 's'}`}
          </p>
        </ExpertOnly>
        <span className="flex-1" />
        {/* The per-node login matrix is node administration (still at ?view=logins); State names invalid logins. */}
        <ExpertOnly>
          <Segmented<View>
            label="Accounts view"
            value={view}
            options={['limits', 'logins']}
            labels={{ limits: 'Limits view', logins: 'Logins per node' }}
            onChange={setView}
          />
        </ExpertOnly>
      </div>
      {view === 'logins' ? <LoginsMatrix accounts={pool} nodes={nodes.data ?? []} /> : limitsView()}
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
              simple ? undefined : (
                <span
                  className="text-[12px] text-tx2"
                  title="A run takes the usable account of the best (lowest) priority; of several with the same priority, the one with the most headroom. Reorder with the arrows or set a priority in Edit."
                >
                  {CHOICE_LABEL}
                </span>
              )
            }
          />
          {reorder.error ? <Note tone="red">{patchError(reorder.error)}</Note> : null}
          <ExpertOnly>{unserved ? <Note tone="yellow">{unserved}</Note> : null}</ExpertOnly>
          <div className="@container">
            <table className="w-full table-fixed text-[13px] @max-[920px]:hidden">
              <thead className="text-[12px] text-tx3">
                <tr className="border-b border-bd">
                  {/* Fixed widths, the limit (and Nodes) columns share the rest: Account never shrinks away (VM-2781). */}
                  {/* Rank + two 28 px arrows + padding (task 416: 84 px let the arrows overflow into Account). */}
                  <th className="w-[108px] py-2 pr-2 pl-4 font-normal">#</th>
                  <th className="w-[180px] px-2 py-2 font-normal @min-[1060px]:w-[230px]">Account</th>
                  <th className="w-[136px] px-2 py-2 font-normal">State</th>
                  {simple ? (
                    <>
                      <th className="px-2 py-2 font-normal">5-hour limit</th>
                      <th className="px-2 py-2 font-normal">Weekly limit</th>
                    </>
                  ) : (
                    <>
                      <th className="px-2 py-2 font-normal">5 h window</th>
                      <th className="px-2 py-2 font-normal">Weekly</th>
                      <th className="px-2 py-2 font-normal">Nodes</th>
                      <th className="w-[72px] px-2 py-2 font-normal">Projects</th>
                      <th className="w-[72px] px-2 py-2 text-right font-normal">Today</th>
                    </>
                  )}
                  <th className="w-[48px] py-2 pr-3 pl-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd">
                {rows.map((r, i) => (
                  <AccountRow key={r.a.id} {...r} index={i} ctx={ctx} />
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-bd @min-[920px]:hidden">
              {rows.map((r, i) => (
                <AccountCard key={r.a.id} {...r} index={i} ctx={ctx} />
              ))}
            </ul>
          </div>
        </Card>
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-[1_1_360px]">
            <OnLimitCard config={config} />
          </div>
          <div className="min-w-0 flex-[2_1_520px]">
            <OnDemand label="Tokens per day">
              <DailyTokens accounts={accounts.data ?? []} />
            </OnDemand>
          </div>
        </div>
      </>
    );
  }
}

type Win = ReturnType<typeof windowUsage>;
type RowCtx = {
  /** The account `?account=` points at (VM-2159). */
  focus: string | null;
  nodes: readonly Node[];
  nodeNames: Map<string, string>;
  projects: ReturnType<typeof useProjectMap>;
  canMove: boolean;
  move: (name: string, dir: -1 | 1) => void;
  last: number;
  now: number;
  today: Map<string, number | undefined>;
  rename: (a: Account) => void;
  /** Place per account id (`priorityRanks`). */
  ranks: Map<string, number>;
  /** Simple mode (VM-2205). */
  simple: boolean;
};
type RowProps = { a: Account; five: Win; week: Win; index: number; ctx: RowCtx };

function Rank({ a, ranks }: { a: Account; ranks: Map<string, number> }) {
  const rank = ranks.get(a.id) ?? 0;
  const shared = [...ranks.values()].filter((r) => r === rank).length > 1;
  return (
    <span className="w-5 shrink-0 font-mono text-[12px] text-tx3" title={rankTitle(a.priority, shared)}>
      {rank}
    </span>
  );
}

/** Up/down arrows of the pool order; 44 px tap targets with a visible outline on phones (task 349). */
function OrderButtons({ a, index, ctx, rank = true }: Pick<RowProps, 'a' | 'index' | 'ctx'> & { rank?: boolean }) {
  const cls =
    'inline-flex size-7 items-center justify-center rounded text-tx2 hover:bg-s3 disabled:opacity-30 max-md:size-11 max-md:rounded-md max-md:border max-md:border-bd max-md:bg-s1';
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 max-md:gap-1.5">
      {rank ? <Rank a={a} ranks={ctx.ranks} /> : null}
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

/**
 * What stands behind a limit bar (VM-2781: the bar's tooltip, and a fold on the cards, which phones can open): how old the
 * provider's report is, VibeMachine's own tokens and the estimated capacity. Simple mode: the capacity only (VM-2205).
 */
export function windowDetails(
  w: Pick<Win, 'tokens'>,
  p: ReturnType<typeof providerWindow>,
  capacity: number | null,
  now: number,
  simple: boolean,
): string {
  return [
    !simple && p ? `from provider · ${ageLabel(p.updatedAt, now)}` : null,
    simple ? null : `${tokens(w.tokens)} tok via VibeMachine`,
    capacity !== null ? `holds about ${capacityLabel(capacity)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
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
  const simple = useKitMode() === 'simple';
  // Task 528: the bar is the provider-reported, account-wide share; VibeMachine's own tokens are in the tooltip.
  const pct = p?.pct ?? 0;
  const fill = accountColor(color);
  const level = pct >= 90 ? 'font-semibold text-red' : pct >= 70 ? 'font-semibold text-yellow' : 'text-tx';
  const reset = p ? (p.resetAt ? `resets ${resetLabel(p.resetAt, now)}` : p.stale ? 'reset since report' : '') : '';
  // Past its reported reset the new window's share is unknown until the next report (VM-1984): no bar, no old figure.
  const known = p !== null && !p.stale;
  return (
    <div className="min-w-0" title={windowDetails(w, p, capacity, now, simple) || undefined}>
      {/* The reset time wraps under the share instead of being cut off in a narrow column (task 410). */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px]">
        <span className={`font-mono ${known ? level : 'text-tx3'}`}>{known ? `${pct}%` : 'unknown'}</span>
        <span className="whitespace-nowrap text-tx3">{reset}</span>
      </div>
      <span
        className="mt-1 block h-1.5 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={
          known ? `${label}: ${pct}% used` : `${label}: unknown${p?.stale ? ' (reset since the report)' : ''}`
        }
        aria-valuenow={known ? pct : undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {known ? <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: fill }} /> : null}
      </span>
      {p ? null : <div className="mt-0.5 text-[11px] break-words text-tx3">updates after the first use</div>}
    </div>
  );
}

/** Dims a switched-off account's cells (VM-739); the State cell with the switch stays clear. */
const offCls = (a: Account) => (a.enabled === false ? 'opacity-55' : '');

/**
 * The owner's on/off switch of an account (VM-739): off = placement skips it, sessions already using it finish. The
 * answer carries the stored account, so the list updates without a refetch. No `If-Match` (VM-2571): on or off is what
 * the owner chose, whatever else changed on the account since the list was loaded.
 */
function EnabledSwitch({ a }: { a: Account }) {
  const qc = useQueryClient();
  const set = useSharedMutation(['accounts', a.id, 'enabled'], {
    mutationFn: (enabled: boolean) =>
      api.ops.updateAccount({ params: { id: a.id }, body: { enabled } }) as Promise<Account>,
    onSuccess: (updated) =>
      qc.setQueryData<Account[]>(ACCOUNTS_KEYS.list, (list) => list?.map((x) => (x.id === updated.id ? updated : x))),
    onError: () => void qc.invalidateQueries({ queryKey: ACCOUNTS_KEYS.list }),
  });
  const on = a.enabled !== false;
  return (
    <>
      <span title={on ? 'On: runs may use it' : 'Off: no new run uses it'} className="inline-flex">
        <Toggle
          on={on}
          label={`${a.name} ${on ? 'on' : 'off'}`}
          saving={set.isPending}
          onChange={(on) => set.mutate(on)}
        />
      </span>
      {set.error ? (
        <ErrorLine className="order-last basis-full text-[12px] [overflow-wrap:anywhere]">
          {`Not switched ${set.variables ? 'on' : 'off'}: ${accountError(set.error)}`}
        </ErrorLine>
      ) : null}
    </>
  );
}

function AccountState({ a, now }: { a: Account; now: number }) {
  const state = shownState(a, now);
  const missing = missingCredential(a);
  // The stored reset or the provider's full window, whichever is later (VM-738).
  const until = limitedUntil(a, now);
  // Simple mode has no Nodes column: an invalid node login shows here (VM-2205).
  const simple = useKitMode() === 'simple';
  const invalid = simple ? invalidLoginsLabel(invalidLogins(a)) : null;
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
        {missing && state === 'ok' ? null : state === 'ok' && accountUnchecked(a) ? (
          // Nothing proved the credential yet (VM-2189): not a green `ok` until a Test or a run does.
          <Pill tone="tx3" title="Not checked yet: no Test and no run has used this credential. Test checks it.">
            not checked
          </Pill>
        ) : (
          <Pill tone={stateTone(state)} title={a.state_reason ?? undefined}>
            {state}
          </Pill>
        )}
        {missing ? (
          <Pill tone={missing.tone} title={missing.reason}>
            {missing.label}
          </Pill>
        ) : null}
        {invalid ? (
          <Pill tone="red" title="Log in again with Re-login under the account's name" wrap>
            {invalid}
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
      {/* The account as an AI integration (VM-824): its health when something is wrong. */}
      <AccountHealth id={a.id} />
    </div>
  );
}

function NodeList({ a, ctx }: { a: Account; ctx: RowCtx }) {
  if (a.secret)
    return (
      <span className="block min-w-0 text-[12px] text-tx3">
        {a.secret_missing ? 'vault · secret missing' : 'vault · all nodes'}
        {/* The whole name (VM-433: 'CLAUDE_SETUP_TOK…' at 1280), never broken inside a word that fits (VM-2862). */}
        <span className="block font-mono text-[11px] break-words" title={a.secret}>
          <SecretName name={a.secret} />
        </span>
      </span>
    );
  if (a.nodes.length === 0) return <span className="text-[12px] text-tx3">not logged in</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {a.nodes.map((id) => {
        const invalid = a.node_states[id]?.state === 'invalid';
        return (
          <EntityLink key={id} to={{ kind: 'node', id }} exists={ctx.nodeNames.has(id)} quiet>
            <Pill tone={invalid ? 'red' : 'tx2'} title={invalid ? (a.node_states[id]?.reason ?? 'invalid') : undefined}>
              {ctx.nodeNames.get(id) ?? id.slice(-6)}
              {invalid ? ' ✕' : ''}
            </Pill>
          </EntityLink>
        );
      })}
    </span>
  );
}

function ProjectList({ a, ctx }: { a: Account; ctx: RowCtx }) {
  if (a.allowed_projects.length === 0) return <span className="text-[12px] text-tx3">all</span>;
  return (
    <span className="line-clamp-2 text-[12px] text-tx2">
      {a.allowed_projects.map((id, i) => {
        const p = ctx.projects.get(id);
        return (
          <span key={id}>
            {i ? ', ' : ''}
            <EntityLink to={p ? { kind: 'project', slug: p.slug } : null}>{p?.name ?? id.slice(-6)}</EntityLink>
          </span>
        );
      })}
    </span>
  );
}

function AccountName({ a }: { a: Account }) {
  const limit = limitOf(a.id, useIntegrations().data);
  return (
    <div className="min-w-0">
      <div className="flex min-h-6 min-w-0 items-center">
        <AccountLabel name={a.name} color={a.color} className="font-[650]" />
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
      <ExpertOnly>
        <AccountLimit limit={limit} />
      </ExpertOnly>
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
 * The refresh of an account's limits (task 541): a confirm, then one tiny provider call on a node whose reported windows
 * replace the bars; the outcome stays under the account until the next refresh. `ask` opens the confirm; `outcome` and
 * `dialog` render where the caller puts them.
 */
function useRefreshLimits(a: Account, now: number) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const refresh = useSharedMutation(['accounts', a.id, 'refresh-limits'], {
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
  const text = refresh.data ? refreshOutcome(refresh.data) : refresh.error ? errorMessage(refresh.error) : null;
  const failed = !!refresh.error || refresh.data?.status === 'failed';
  const outcome =
    text && !refresh.isPending ? (
      <p className={`text-[11px] break-words ${failed ? 'text-red' : 'text-tx3'}`} aria-live="polite">
        {text}
        {refresh.data?.status === 'ok' && a.provider_limits ? ` · ${ageLabel(a.provider_limits.updated_at, now)}` : ''}
      </p>
    ) : null;
  const dialog = confirm ? (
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
  ) : null;
  return { pending: refresh.isPending, ask: () => setConfirm(true), outcome, dialog };
}

/**
 * The owner's login check of an account (VM-2209): calls that spend no limits, so no confirm. The answer carries the
 * stored account (a refused login turned invalid); `outcome` renders where the caller puts it.
 */
function useCheckLogin(a: Account) {
  const qc = useQueryClient();
  const check = useSharedMutation(['accounts', a.id, 'check-login'], {
    mutationFn: () => api.ops.checkAccountLogin({ params: { id: a.id } }) as Promise<AccountLoginCheckResult>,
    onSuccess: (r) => {
      qc.setQueryData<Account[]>(ACCOUNTS_KEYS.list, (list) =>
        list?.map((x) => (x.id === r.account.id ? r.account : x)),
      );
    },
  });
  const result = check.data ? loginCheckOutcome(check.data) : null;
  const text = result?.text ?? (check.error ? errorMessage(check.error) : null);
  const failed = !!check.error || !!result?.failed;
  const outcome =
    text && !check.isPending ? (
      <p
        data-testid="login-check-outcome"
        className={`text-[11px] break-words ${failed ? 'text-red' : 'text-tx3'}`}
        aria-live="polite"
      >
        {text}
      </p>
    ) : null;
  // Only Claude and Codex logins can be checked.
  const can = a.provider === 'claude' || a.provider === 'codex';
  return { can, pending: check.isPending, run: () => check.mutate(), outcome };
}

interface MenuAction {
  pending: boolean;
  run: () => void;
}

/** An account's menu (VM-2781), the same in both modes; what the account cannot do is left out. */
export function accountMenu(
  a: Pick<Account, 'name' | 'state' | 'secret' | 'node_states'>,
  does: {
    edit: () => void;
    refresh: MenuAction;
    check: MenuAction | null;
    test: MenuAction | null;
    replace: () => void;
    markWorking: () => void;
  },
): RowMenuItem[] {
  const item = (label: string, busy: string, aria: string, action: MenuAction): RowMenuItem => ({
    label: action.pending ? busy : label,
    aria,
    disabled: action.pending,
    onSelect: action.run,
  });
  return [
    { label: 'Edit', aria: `Edit ${a.name}`, onSelect: does.edit },
    item('Refresh limits', 'Asking the provider…', `Refresh limits of ${a.name}`, does.refresh),
    ...(does.check ? [item('Check login', 'Checking…', `Check login of ${a.name}`, does.check)] : []),
    ...(does.test ? [item('Test', 'Testing…', `Test ${a.name}`, does.test)] : []),
    ...(a.secret ? [{ ...replaceLabels(a), onSelect: does.replace }] : []),
    ...(markedInvalid(a)
      ? [{ label: 'Mark as working again', aria: `Mark ${a.name} as working again`, onSelect: does.markWorking }]
      : []),
  ];
}

const replaceLabels = (a: Pick<Account, 'name' | 'state'>) =>
  a.state === 'invalid'
    ? { label: 'Re-login', aria: `Re-login ${a.name}` }
    : { label: 'Replace token', aria: `Replace the credential of ${a.name}` };

const FIX_CLS =
  'inline-flex min-h-7 items-center gap-1 rounded text-[12px] font-semibold text-red hover:underline max-md:min-h-11';

/**
 * A dialog of an account's row, rendered outside it (VM-2986): the table row and the card are both in the page and CSS
 * hides one by width, which took an open dialog (and the token pasted into it) with it when a phone was turned.
 */
const overPage = (dialog: ReactNode) => (dialog ? createPortal(dialog, document.body) : null);

/**
 * The actions of an account: `menu` ends its row or tops its card, `outcome` (what the last ones answered) goes under its
 * name; the table row and the card show the same state (`useSharedMutation`, VM-3032). `fix` is Re-login / Replace token in sight, only while the account is broken without it (simple mode: also
 * Re-login per machine).
 */
function useAccountActions(a: Account, ctx: RowCtx) {
  const refresh = useRefreshLimits(a, ctx.now);
  const login = useCheckLogin(a);
  const test = useAccountTest(a.id);
  const integrated = useIntegrations().data?.some((i) => i.id === a.id) ?? false;
  const [replacing, setReplacing] = useState(false);
  const [marking, setMarking] = useState(false);
  const replace = () => setReplacing(true);
  const items = accountMenu(a, {
    edit: () => ctx.rename(a),
    refresh: { pending: refresh.pending, run: refresh.ask },
    check: login.can ? { pending: login.pending, run: login.run } : null,
    test: integrated ? { pending: test.pending, run: test.run } : null,
    replace,
    markWorking: () => setMarking(true),
  });
  const busy = [
    refresh.pending ? 'Asking the provider…' : null,
    login.pending ? 'Checking the login…' : null,
    test.pending ? 'Testing…' : null,
  ].filter(Boolean);
  const labels = replaceLabels(a);
  return {
    menu: (
      <>
        <RowMenu items={items} label={`Actions of ${a.name}`} />
        {overPage(refresh.dialog)}
        {overPage(
          marking && <MarkWorkingDialog account={a} nodeNames={ctx.nodeNames} onClose={() => setMarking(false)} />,
        )}
        {overPage(replacing && <CredentialDialog account={a} onClose={() => setReplacing(false)} />)}
      </>
    ),
    fix:
      a.secret && (a.state === 'invalid' || a.secret_missing) ? (
        <button type="button" onClick={replace} aria-label={labels.aria} className={FIX_CLS}>
          <KeyRound size={12} aria-hidden="true" />
          {labels.label}
        </button>
      ) : ctx.simple ? (
        <MachineLogins a={a} nodes={ctx.nodes} />
      ) : null,
    outcome: (
      <>
        {busy.length ? (
          <p className="text-[11px] text-tx3" aria-live="polite">
            {busy.join(' ')}
          </p>
        ) : null}
        {refresh.outcome}
        {login.outcome}
        {test.pending ? null : <AccountTestResult result={test.result} />}
      </>
    ),
  };
}

/**
 * Simple mode's way back from "login invalid on N machines" (VM-2506): one line per machine with its name and Re-login,
 * the device login of Logins per node. A machine that is not ready cannot log in, and its line says why.
 */
function MachineLogins({ a, nodes }: { a: Account; nodes: readonly Node[] }) {
  const [target, setTarget] = useState<Node | null>(null);
  const invalid = invalidLoginNodes(a);
  const broken = nodes.filter((n) => invalid.includes(n.id));
  if (a.secret || broken.length === 0) return null;
  return (
    <>
      <ul className="flex flex-col">
        {broken.map((n) => (
          <li key={n.id} className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px]">
            <span className="min-w-0 font-mono text-[11px] text-tx2 [overflow-wrap:anywhere]">{n.name}</span>
            {n.status === 'ready' ? (
              <button
                type="button"
                onClick={() => setTarget(n)}
                aria-label={`Re-login ${a.name} on ${n.name}`}
                className={FIX_CLS}
              >
                <KeyRound size={12} aria-hidden="true" />
                Re-login
              </button>
            ) : (
              <span className="text-[11px] text-tx3">{`is ${n.status}: log in again once it is ready`}</span>
            )}
          </li>
        ))}
      </ul>
      {overPage(target && <DeviceLoginDialog account={a} node={target} onClose={() => setTarget(null)} />)}
    </>
  );
}

function AccountRow({ a, five, week, index, ctx }: RowProps) {
  const focused = ctx.focus === a.id;
  const actions = useAccountActions(a, ctx);
  return (
    <tr className="align-top" data-account-id={a.id} aria-current={focused ? 'true' : undefined}>
      <td className="py-2.5 pr-2 pl-4">
        <OrderButtons a={a} index={index} ctx={ctx} />
      </td>
      <td className={`px-2 py-2.5 ${offCls(a)}`}>
        <AccountName a={a} />
        {actions.fix}
        {actions.outcome}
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
      {ctx.simple ? null : (
        <>
          <td className={`px-2 py-2.5 ${offCls(a)}`}>
            <NodeList a={a} ctx={ctx} />
          </td>
          <td className={`px-2 py-2.5 ${offCls(a)}`}>
            <ProjectList a={a} ctx={ctx} />
          </td>
          <td className={`px-2 py-2.5 text-right font-mono text-[12px] ${offCls(a)}`} title="Tokens used today">
            {tokens(ctx.today.get(a.id))}
          </td>
        </>
      )}
      <td className="py-2 pr-3 pl-2">{actions.menu}</td>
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
  const focused = ctx.focus === a.id;
  const actions = useAccountActions(a, ctx);
  const fiveP = providerWindow(a, 'five', ctx.now);
  const weekP = providerWindow(a, 'week', ctx.now);
  const fiveCap = windowCapacity(a, 'five_hour', ctx.now);
  const weekCap = windowCapacity(a, 'weekly', ctx.now);
  return (
    <li className="flex flex-col gap-2 px-4 py-3" data-account-id={a.id} aria-current={focused ? 'true' : undefined}>
      {/* Rank, name and the order arrows share the top row (task 349); the state sits under the name. */}
      <div className="flex min-w-0 items-start gap-2">
        {/* As tall as the name row, so the number sits on the name's line (VM-433). */}
        <span className="flex h-6 items-center">
          <Rank a={a} ranks={ctx.ranks} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className={offCls(a)}>
            <AccountName a={a} />
            {actions.fix}
            {actions.outcome}
          </div>
          <AccountState a={a} now={ctx.now} />
        </div>
        <OrderButtons a={a} index={index} ctx={ctx} rank={false} />
        {actions.menu}
      </div>
      <div className={`flex flex-col gap-2 ${offCls(a)}`}>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="text-[11px] text-tx3">{ctx.simple ? '5-hour limit' : '5 h'}</div>
            <WindowBar
              w={five}
              p={fiveP}
              capacity={fiveCap}
              label={`${a.name} 5 h window`}
              now={ctx.now}
              color={a.color}
            />
          </div>
          <div>
            <div className="text-[11px] text-tx3">{ctx.simple ? 'Weekly limit' : 'Weekly'}</div>
            <WindowBar
              w={week}
              p={weekP}
              capacity={weekCap}
              label={`${a.name} weekly window`}
              now={ctx.now}
              color={a.color}
            />
          </div>
        </div>
        {ctx.simple ? null : (
          <>
            <div className="grid gap-x-4 gap-y-2 @min-[600px]:grid-cols-3">
              {line('Nodes', <NodeList a={a} ctx={ctx} />)}
              {line('Projects', <ProjectList a={a} ctx={ctx} />)}
              {line('Today', <span className="font-mono">{`${tokens(ctx.today.get(a.id))} tok`}</span>)}
            </div>
            <details className="group text-[12px] text-tx3">
              <summary className="flex min-h-7 w-fit cursor-pointer items-center hover:text-tx max-md:min-h-11">
                <span aria-hidden="true" className="mr-1 inline-block transition-transform group-open:rotate-90">
                  ›
                </span>
                About these limits
              </summary>
              {line('5 h', windowDetails(five, fiveP, fiveCap, ctx.now, false))}
              {line('Weekly', windowDetails(week, weekP, weekCap, ctx.now, false))}
            </details>
          </>
        )}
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
        <QueryLoadError what="the token usage" q={usage} />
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
  fallback: 'Runs switch to the other provider, with its model from the model table.',
  ask: 'An inbox item asks you whether to wait or fall back.',
};

function OnLimitCard({ config }: { config: UseQueryResult<ConfigDocument> }) {
  const doc = config.data;
  const patch = useConfigPatch();
  const limits = limitsOf(doc);
  // Simple mode (VM-2205): plain choices, no raw key or layering note, the fallback and wait details on demand.
  const simple = useKitMode() === 'simple';
  return (
    <Card>
      <CardHeader
        title={<span className="whitespace-normal">When an account hits its limit</span>}
        right={simple ? undefined : <span className="font-mono">limits.on_limit</span>}
      />
      {config.error ? (
        <QueryLoadError what="the settings" q={config} />
      ) : !doc ? (
        <Note>Loading…</Note>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              label="On-limit policy"
              value={limits.on_limit}
              options={ON_LIMIT}
              {...(simple ? { labels: PLAIN_ON_LIMIT } : {})}
              saving={patch.isPending}
              onChange={(on_limit) => patch.mutate({ limits: { on_limit }, version: doc.version })}
            />
            {limits.on_limit && <span className="text-tx2">{POLICY_TEXT[limits.on_limit]}</span>}
          </div>
          {patch.error ? <ErrorLine className="text-[12px]">{patchError(patch.error)}</ErrorLine> : null}
          <OnDemand label="Details">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12px]">
              {/* The fallback is the other provider's cell of the model table (VM-1675): no per-mode list. */}
              <dt className="text-tx3">Fallback</dt>
              <dd className="text-tx2">
                {simple ? (
                  "the other provider's model"
                ) : (
                  <>
                    the other provider (<span className="font-mono">models.&lt;mode&gt;</span>)
                  </>
                )}
              </dd>
              <dt className="text-tx3">Wait</dt>
              <dd className="font-mono text-tx2">
                {limits.wait?.max_hours !== undefined
                  ? `up to ${limits.wait.max_hours} h, then ${limits.wait.then ?? 'ask'}`
                  : '—'}
              </dd>
            </dl>
          </OnDemand>
          <ExpertOnly>
            <p className="text-[12px] text-tx3">
              Global setting; projects may override it in their settings. The pool order above is each account&rsquo;s
              priority.
            </p>
          </ExpertOnly>
        </div>
      )}
    </Card>
  );
}

const nameField =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx hover:border-tx3 max-md:h-11';

/**
 * Edits an account's name, colour, plan and priority (VM-1728: lower first; equal priorities share the work by
 * headroom). A rename (task VM-46): runs, projects and usage keep it (they use its id); the master audits
 * `account.renamed`, and the CLI still accepts the old name. The colour (task VM-348): one of the 64 palette swatches, in a popover
 * (VM-2802); others' colours are marked.
 */
export function EditAccountDialog({
  account,
  others,
  onClose,
}: {
  account: Account;
  others: Account[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(account.name);
  const [color, setColor] = useState(account.color);
  // '' = from the login (the provider's plan); otherwise the owner's choice (VM-970).
  const ownerPlan = account.plan_source === 'owner' ? (account.plan ?? '') : '';
  const [plan, setPlan] = useState(ownerPlan);
  const [priority, setPriority] = useState(String(account.priority));
  const prio = /^-?\d+$/.test(priority.trim()) ? Number(priority.trim()) : null;
  const next = name.trim();
  // Changed meanwhile (VM-2571): the next Save goes to the account as it is now; only the fields edited here are sent.
  const [version, setVersion] = useState(account.version);
  // Use for (VM-2845) belongs to the account's ai integration (same id), so it is a request of its own.
  const integrations = useIntegrations();
  const me = useMe().data;
  const row = integrations.data?.find((i) => i.id === account.id);
  const [picked, setPicked] = useState<SessionMode[] | null>(null);
  const modes = picked ?? row?.run_modes ?? [];
  const modesChanged = row !== undefined && String(storedModes(modes)) !== String(storedModes(row.run_modes ?? []));
  const accountChanged =
    next !== account.name || color !== account.color || plan !== ownerPlan || prio !== account.priority;
  const warning = choiceWarning(
    account,
    others,
    integrations.data?.map((i) => (i.id === account.id ? { ...i, run_modes: storedModes(modes) } : i)),
  );
  const save = useMutation({
    mutationFn: async () => {
      // First: an account PATCH is mirrored into the integration and moves its version. The list keeps what was
      // stored, so a second Save after the account PATCH failed sends only that one.
      if (modesChanged) {
        const stored = (await api.ops.patchIntegration(
          { params: { ref: row.id }, body: { run_modes: storedModes(modes) } },
          { ifVersion: row.version },
        )) as Integration;
        qc.setQueryData<Integration[]>(INTEGRATIONS_KEY, (l) => l?.map((i) => (i.id === stored.id ? stored : i)));
      }
      if (accountChanged) await saveAccount();
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['config'] });
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      onClose();
    },
  });
  const saveAccount = () =>
    api.ops
      .updateAccount(
        {
          params: { id: account.id },
          body: {
            ...(next !== account.name ? { name: next } : {}),
            ...(color !== account.color ? { color } : {}),
            ...(plan !== ownerPlan ? { plan: plan || null } : {}),
            ...(prio !== null && prio !== account.priority ? { priority: prio } : {}),
          },
        },
        { ifVersion: version },
      )
      .catch((err: unknown) => {
        setVersion((v) => conflictVersion(err) ?? v);
        throw err;
      });
  const taken = next !== account.name && others.some((o) => o.name === next);
  const valid = next.length > 0; // like Add account: any non-empty name, unique
  const ok = valid && !taken && prio !== null && (accountChanged || modesChanged);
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
      size="form"
      title={`Edit ${account.name}`}
      onClose={onClose}
      actions={
        <>
          {/* By the buttons: the form scrolls, its end is out of sight. */}
          {save.error ? (
            <ErrorLine className="basis-full pt-2 text-[13px]">{accountError(save.error)}</ErrorLine>
          ) : null}
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex flex-col gap-1 text-[12px]">
          <div className="flex min-w-0 items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-tx2">
              Name
              <input
                className={nameField}
                value={name}
                autoFocus
                maxLength={100}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={next !== '' && (!valid || taken)}
                aria-describedby={taken ? 'account-name-taken' : undefined}
              />
            </label>
            <AccountColorField value={color} onChange={setColor} usedBy={usedBy} />
          </div>
          {taken ? (
            <span id="account-name-taken" className="text-red">
              Another account has this name.
            </span>
          ) : null}
        </div>
        {next !== account.name ? (
          <p className="text-[12px] text-tx2">
            Runs, projects and usage keep the account. The CLI accepts the old name for a while, with a hint.
          </p>
        ) : null}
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
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          Priority
          <input
            className={nameField}
            inputMode="numeric"
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            aria-invalid={prio === null}
          />
          <span className="text-tx3">
            Lower goes first: runs take the usable {account.provider} account of the lowest priority; accounts with the
            same priority share the work, the one with the most headroom first.
          </span>
        </label>
        <ExpertOnly>
          {row ? (
            <UseForField
              value={modes}
              onChange={setPicked}
              warning={warning}
              refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null}
            />
          ) : integrations.error ? (
            <p className="text-[12px] text-tx2">
              {`Use for: the kinds of runs could not be read. ${errorMessage(integrations.error)}`}
            </p>
          ) : null}
        </ExpertOnly>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
