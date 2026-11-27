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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, ConfigDocument, Node, UsageWindow } from '@vibem/shared';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { tokens, usd } from '../ui/format.js';
import { Card, CardHeader, EmptyState, Note, Pill, toneVar, type Tone } from '../ui/kit.js';
import { useProjectMap } from '../ui/projects.js';
import { LoginsMatrix } from './AccountLogins.js';
import { Segmented } from './controls.js';
import { useNodeList } from './NodesPage.js';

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
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
}

export function stateTone(state: Account['state']): Tone {
  // DESIGN §4: a limited account is red like the other states that stop work (task 372).
  return state === 'ok' ? 'green' : 'red';
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function useAccounts() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } as never })).items as Account[],
    refetchInterval: 60_000,
  });
}

function useGlobalConfig() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.config,
    queryFn: () => api.ops.getConfig({ query: { effective: true } as never }) as Promise<ConfigDocument>,
    staleTime: 30_000,
  });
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
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'logins' ? 'logins' : 'limits';
  const accounts = useAccounts();
  const config = useGlobalConfig();
  const nodes = useNodeList();
  const projects = useProjectMap();
  const patch = useConfigPatch();

  if (accounts.error) return <Note tone="red">{errorMessage(accounts.error)}</Note>;
  if (accounts.isPending) return <Note>Loading…</Note>;
  if (accounts.data.length === 0) {
    return (
      <EmptyState title="No provider account yet">
        Add one with <span className="font-mono text-[12px]">vibem account add &lt;name&gt; --provider claude</span>.
      </EmptyState>
    );
  }
  const limits = limitsOf(config.data);
  const pool = poolOrder(accounts.data, limits.account_order ?? []);
  const nodeNames = new Map((nodes.data ?? []).map((n: Node) => [n.id, n.name]));
  const now = Date.now();
  const rows = pool.map((a) => ({
    a,
    five: windowUsage(a.usage_windows.five_hour, WINDOW_MS.five_hour, now),
    week: windowUsage(a.usage_windows.weekly, WINDOW_MS.weekly, now),
  }));
  const max5 = Math.max(1, ...rows.map((r) => r.five.tokens));
  const maxW = Math.max(1, ...rows.map((r) => r.week.tokens));
  const canMove = config.data !== undefined && !patch.isPending;
  const move = (name: string, dir: -1 | 1) => {
    if (!config.data) return;
    const names = pool.map((a) => a.name);
    const next = moveName(names, name, dir);
    if (next !== names) patch.mutate({ limits: { account_order: next }, version: config.data.version });
  };
  const ctx: RowCtx = { max5, maxW, nodeNames, projects, canMove, move, last: rows.length - 1, now };

  const providers = new Set(accounts.data.map((a) => a.provider)).size;
  const setView = (v: View) => {
    const next = new URLSearchParams(params);
    if (v === 'limits') next.delete('view');
    else next.set('view', v);
    setParams(next, { replace: true });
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
      </div>
      {view === 'logins' ? <LoginsMatrix accounts={pool} nodes={nodes.data ?? []} /> : limitsView()}
    </div>
  );

  function limitsView() {
    return (
      <>
        <Card>
          <CardHeader title="Account pool" right={<span>in selection order</span>} />
          {patch.error ? <Note tone="red">{patchError(patch.error)}</Note> : null}
          <div className="max-md:hidden">
            <table className="w-full table-fixed text-left text-[13px]">
              <thead className="text-[12px] text-tx3">
                <tr className="border-b border-bd">
                  <th className="w-[84px] px-4 py-2 font-normal">#</th>
                  <th className="px-2 py-2 font-normal">Account</th>
                  <th className="w-[120px] px-2 py-2 font-normal">State</th>
                  <th className="w-[20%] px-2 py-2 font-normal">5 h window</th>
                  <th className="w-[20%] px-2 py-2 font-normal">Weekly</th>
                  <th className="w-[14%] px-2 py-2 font-normal">Nodes</th>
                  <th className="w-[14%] px-4 py-2 font-normal">Projects</th>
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
        <OnLimitCard doc={config.data} loading={config.isPending} error={config.error} />
      </>
    );
  }
}

type Win = ReturnType<typeof windowUsage>;
type RowCtx = {
  max5: number;
  maxW: number;
  nodeNames: Map<string, string>;
  projects: ReturnType<typeof useProjectMap>;
  canMove: boolean;
  move: (name: string, dir: -1 | 1) => void;
  last: number;
  now: number;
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

function WindowBar({ w, max, label, now }: { w: Win; max: number; label: string; now: number }) {
  const pct = (w.tokens / max) * 100;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="font-mono text-tx2">{tokens(w.tokens)}</span>
        <span className="truncate text-tx3">{w.resetAt ? `resets ${resetLabel(w.resetAt, now)}` : 'idle'}</span>
      </div>
      <span
        className="mt-1 block h-1.5 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={`${label}: ${tokens(w.tokens)} tokens`}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: toneVar('blue') }} />
      </span>
      <div className="mt-0.5 truncate font-mono text-[11px] text-tx3">
        {w.runs} runs · {usd(w.cost_usd)}
      </div>
    </div>
  );
}

function AccountState({ a, now }: { a: Account; now: number }) {
  return (
    <div className="min-w-0">
      <Pill tone={stateTone(a.state)} title={a.state_reason ?? undefined}>
        {a.state}
      </Pill>
      {a.limited_until && Date.parse(a.limited_until) > now && (
        <div className="mt-0.5 truncate text-[11px] text-tx3">until {resetLabel(a.limited_until, now)}</div>
      )}
      {a.state_reason && a.state !== 'ok' && (
        <div className="mt-0.5 line-clamp-2 text-[11px] text-tx3" title={a.state_reason}>
          {a.state_reason}
        </div>
      )}
    </div>
  );
}

function NodeList({ a, ctx }: { a: Account; ctx: RowCtx }) {
  if (a.secret) return <span className="text-[12px] text-tx3">vault ({a.secret}) · all nodes</span>;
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

function AccountName({ a }: { a: Account }) {
  return (
    <div className="min-w-0">
      <div className="truncate font-[650]">{a.name}</div>
      <div className="truncate font-mono text-[11px] text-tx3">
        {a.provider} · {a.kind === 'api_key' ? 'API key' : 'subscription'}
      </div>
    </div>
  );
}

function AccountRow({ a, five, week, index, ctx }: RowProps) {
  return (
    <tr className="align-top">
      <td className="px-4 py-2.5">
        <OrderButtons a={a} index={index} ctx={ctx} />
      </td>
      <td className="px-2 py-2.5">
        <AccountName a={a} />
      </td>
      <td className="px-2 py-2.5">
        <AccountState a={a} now={ctx.now} />
      </td>
      <td className="px-2 py-2.5">
        <WindowBar w={five} max={ctx.max5} label={`${a.name} 5 h window`} now={ctx.now} />
      </td>
      <td className="px-2 py-2.5">
        <WindowBar w={week} max={ctx.maxW} label={`${a.name} weekly window`} now={ctx.now} />
      </td>
      <td className="px-2 py-2.5">
        <NodeList a={a} ctx={ctx} />
      </td>
      <td className="px-4 py-2.5">
        <ProjectList a={a} ctx={ctx} />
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
        <span className="pt-0.5">
          <Rank index={index} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <AccountName a={a} />
          <AccountState a={a} now={ctx.now} />
        </div>
        <OrderButtons a={a} index={index} ctx={ctx} rank={false} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <div className="text-[11px] text-tx3">5 h</div>
          <WindowBar w={five} max={ctx.max5} label={`${a.name} 5 h window`} now={ctx.now} />
        </div>
        <div>
          <div className="text-[11px] text-tx3">Weekly</div>
          <WindowBar w={week} max={ctx.maxW} label={`${a.name} weekly window`} now={ctx.now} />
        </div>
      </div>
      {line('Nodes', <NodeList a={a} ctx={ctx} />)}
      {line('Projects', <ProjectList a={a} ctx={ctx} />)}
    </li>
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
