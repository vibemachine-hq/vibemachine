/**
 * Usage (SPEC §15 Metrics, task VM-309 of VM-8): tokens, cost, duration and success over a range (24 h, 7 d, 30 d),
 * optionally for one project — KPI tiles, cost or tokens over time (`GET /usage`), breakdowns by project, model,
 * account and task (`GET /runs/stats`) and the most expensive runs (`GET /runs`). Range, project, metric, breakdown
 * and the chart's split by account (VM-740, `GET /usage?group=account`) live in the URL.
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import type { Account, Run, RunGroup, RunStats, Task, UsageReport } from '@vibem/shared';
import { Fragment, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { tokens, usd } from '../ui/format.js';
import {
  Card,
  CardHeader,
  Chip,
  Kpi,
  ModePill,
  Note,
  SCROLL_FADE,
  StatusPill,
  statusTone,
  toneVar,
} from '../ui/kit.js';
import { runHref, useProjectMap, useProjects } from '../ui/projects.js';
import { AccountDot } from '../ui/accountColors.js';
import { AccountsSection } from './usage/AccountsSection.js';
import { EfficiencySection } from './usage/EfficiencySection.js';
import { NodesSection } from './usage/NodesSection.js';
import { SpendSection } from './usage/SpendSection.js';
import { AccountLegend, accountKey, accountSeries } from '../ui/usageAccounts.js';

export const USAGE_RANGES = ['24h', '7d', '30d'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
const RANGE_LABEL: Record<UsageRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' };
const RANGE_MS: Record<UsageRange, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

export const USAGE_BREAKDOWNS = ['project', 'model', 'account', 'task'] as const;
export type UsageBreakdown = (typeof USAGE_BREAKDOWNS)[number];
const GROUP_BY: Record<UsageBreakdown, string> = {
  project: 'project_id',
  model: 'provider,model',
  account: 'account_id',
  task: 'task_id',
};

type Metric = 'cost' | 'tokens';

/** All tokens of a usage record or run group (input, output and cache). */
export function totalTokens(u: { input: number; output: number; cache_read: number; cache_write: number }): number {
  return u.input + u.output + u.cache_read + u.cache_write;
}

/**
 * Parts of the Tokens tile's sub line (task VM-366): input, output and — when there is any — cache read + write, so
 * the line accounts for the whole `totalTokens` value shown above it.
 */
export function tokenParts(u: { input: number; output: number; cache_read: number; cache_write: number }): string[] {
  const cache = u.cache_read + u.cache_write;
  return [`${tokens(u.input)} in`, `${tokens(u.output)} out`, ...(cache > 0 ? [`${tokens(cache)} cache`] : [])];
}

/** `2h 5m`, `14m`, `40s`; `—` without a value. */
export function shortDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

/**
 * Share of ended unattended runs that succeeded, `—` when none ended. Chat/controller sessions are counted apart
 * (`sessions`, task VM-410): ending a session is not a failure.
 */
export function successRate(g: Pick<RunGroup, 'succeeded' | 'failed' | 'other'>): string {
  const ended = endedRuns(g);
  return ended === 0 ? '—' : `${Math.round((g.succeeded / ended) * 100)}%`;
}

/** Ended unattended runs (dev, test, merge, research): the base of the success rate (VM-410). */
export function endedRuns(g: Pick<RunGroup, 'succeeded' | 'failed' | 'other'>): number {
  return g.succeeded + g.failed + g.other;
}

/** Sub line of the Runs tile: the success rate and what it is taken over (VM-410). */
export function runsSub(g: Pick<RunGroup, 'succeeded' | 'failed' | 'other'>): string {
  const ended = endedRuns(g);
  return ended === 0 ? 'none ended' : `${successRate(g)} of ${ended} succeeded`;
}

/** The groups summed into one (KPI tiles). */
export function sumGroups(groups: readonly RunGroup[]): Omit<RunGroup, 'key'> {
  const t = {
    runs: 0,
    succeeded: 0,
    failed: 0,
    other: 0,
    active: 0,
    sessions: 0,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    cost_usd: 0,
    duration_ms: 0,
    timed: 0,
  };
  for (const g of groups) for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += g[k] ?? 0;
  // Tasks verified or rejected per ended test run (task VM-511).
  const tested = groups.filter((g) => g.test_tasks);
  if (tested.length === 0) return t;
  const test_tasks = { runs: 0, tasks: 0 };
  for (const g of tested) {
    test_tasks.runs += g.test_tasks!.runs;
    test_tasks.tasks += g.test_tasks!.tasks;
  }
  return { ...t, test_tasks };
}

/** "3.4 tasks per test run" (task VM-511), or null without an ended test run. */
export function testTasksSub(g: Pick<RunGroup, 'test_tasks'>): string | null {
  const t = g.test_tasks;
  if (!t || t.runs === 0) return null;
  const mean = t.tasks / t.runs;
  const n = mean.toFixed(mean >= 10 || Number.isInteger(mean) ? 0 : 1);
  return `${n} task${n === '1' ? '' : 's'} per test run`;
}

export interface UsageBucket {
  /** Bucket start (ms). */
  at: number;
  cost: number;
  tokens: number;
  unpriced: number;
  /** Cost and tokens per account (key: account id, `''` = no account; VM-740) — filled from a `group=account` report. */
  byAccount: Record<string, { cost: number; tokens: number }>;
}

/** The report's series summed per bucket, with empty buckets filled in, oldest first. */
export function usageBuckets(report: Pick<UsageReport, 'since' | 'until' | 'by' | 'series'>): UsageBucket[] {
  const step = report.by === 'day' ? 86_400_000 : report.by === 'hour' ? 3_600_000 : 60_000;
  const floor = (t: number) => Math.floor(t / step) * step;
  const byAt = new Map<number, UsageBucket>();
  for (let t = floor(Date.parse(report.since)); t <= Date.parse(report.until); t += step) {
    byAt.set(t, { at: t, cost: 0, tokens: 0, unpriced: 0, byAccount: {} });
  }
  for (const p of report.series) {
    const at = floor(Date.parse(p.bucket));
    const b = byAt.get(at) ?? { at, cost: 0, tokens: 0, unpriced: 0, byAccount: {} };
    b.cost += p.cost_usd;
    b.tokens += totalTokens(p);
    b.unpriced += p.unpriced;
    const acc = (b.byAccount[accountKey(p)] ??= { cost: 0, tokens: 0 });
    acc.cost += p.cost_usd;
    acc.tokens += totalTokens(p);
    byAt.set(at, b);
  }
  return [...byAt.values()].sort((a, b) => a.at - b.at);
}

/**
 * Start of a range's chart window, aligned to whole buckets so an N-day range has N bars and 24 hours 24 (VM-433: a
 * rolling `since` floored into one partial bucket more, '7 days' drew 8 bars and 24 h started and ended at '02:00').
 */
export function rangeStart(range: UsageRange, now: number): string {
  const step = range === '24h' ? 3_600_000 : 86_400_000;
  const count = range === '24h' ? 24 : range === '7d' ? 7 : 30;
  return new Date(Math.floor(now / step) * step - (count - 1) * step).toISOString();
}

function bucketLabel(at: number, by: UsageReport['by']): string {
  const d = new Date(at);
  if (by === 'day') return d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function useUsageReport(range: UsageRange, project: string | null, byAccount: boolean) {
  return useQuery({
    queryKey: ['usage', 'page', range, project, byAccount],
    queryFn: async () =>
      (await api.ops.getUsage({
        query: {
          since: rangeStart(range, Date.now()),
          by: range === '24h' ? 'hour' : 'day',
          ...(project ? { project } : {}),
          ...(byAccount ? { group: 'account' } : {}),
        } as never,
      })) as UsageReport,
    refetchInterval: 60_000,
  });
}

function useStats(breakdown: UsageBreakdown, since: string, project: string | null) {
  return useQuery({
    queryKey: ['runs', 'stats', 'usage-page', breakdown, since, project],
    queryFn: async () =>
      (await api.ops.getRunStats({
        query: { group_by: GROUP_BY[breakdown], since, ...(project ? { project } : {}) } as never,
      })) as RunStats,
    refetchInterval: 60_000,
  });
}

function useRecentRuns(since: string, project: string | null) {
  return useQuery({
    queryKey: ['runs', 'usage-page', since, project],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { since, limit: 200, ...(project ? { project } : {}) } as never }))
        .items as Run[],
    refetchInterval: 60_000,
  });
}

function useAccounts() {
  return useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    staleTime: 60_000,
  });
}

/** Tasks by id for the task breakdown (one request per shown task; at most {@link ROWS}). */
function useTasks(ids: readonly string[]): Map<string, Task> {
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: ['tasks', 'one', id],
      queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
      staleTime: 60_000,
      retry: false,
    })),
  });
  return new Map(results.flatMap((r) => (r.data ? [[r.data.id, r.data] as const] : [])));
}

/** Rows per breakdown table. */
const ROWS = 15;

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function UsagePage() {
  const [params, setParams] = useSearchParams();
  const range = (USAGE_RANGES as readonly string[]).includes(params.get('range') ?? '')
    ? (params.get('range') as UsageRange)
    : '7d';
  const breakdown = (USAGE_BREAKDOWNS as readonly string[]).includes(params.get('by') ?? '')
    ? (params.get('by') as UsageBreakdown)
    : 'project';
  const metric: Metric = params.get('metric') === 'tokens' ? 'tokens' : 'cost';
  const project = params.get('project');
  const split = params.get('split') === 'account';
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v === null) next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true });
  };
  // One `since` per range and minute, so the queries share it and keys stay stable between renders.
  const since = sinceFor(range);
  const projects = useProjects().data ?? [];
  const totals = useStats('project', since, project);
  const sum = totals.data ? sumGroups(totals.data.groups) : null;
  const report = useUsageReport(range, project, split);
  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto ${SCROLL_FADE}`} aria-label="Range">
          {USAGE_RANGES.map((r) => (
            <Chip key={r} active={range === r} onClick={() => set('range', r === '7d' ? null : r)}>
              {RANGE_LABEL[r]}
            </Chip>
          ))}
        </div>
        <select
          aria-label="Project"
          value={project ?? ''}
          onChange={(e) => set('project', e.target.value || null)}
          className="h-8 w-[240px] max-w-full min-w-0 truncate rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx md:ml-auto"
        >
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.slug}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      {totals.error ? <Note tone="red">{errorMessage(totals.error)}</Note> : null}
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <Kpi
          label="Cost"
          value={sum ? usd(sum.cost_usd) : '…'}
          sub={report.data?.totals.unpriced ? `excl. ${report.data.totals.unpriced} unpriced` : 'priced usage'}
        />
        <Kpi
          label="Tokens"
          value={sum ? tokens(totalTokens(sum)) : '…'}
          sub={
            sum ? (
              <span title={tokenParts(sum).join(' · ')}>
                {tokenParts(sum).map((p, i) => (
                  // Wraps between the parts only (phone: the tile is half the width).
                  <Fragment key={p}>
                    {i > 0 ? ' · ' : null}
                    <span className="whitespace-nowrap">{p}</span>
                  </Fragment>
                ))}
              </span>
            ) : null
          }
          wrap
        />
        <Kpi
          label="Runs"
          value={sum ? sum.runs : '…'}
          sub={
            sum ? (
              <span title="Ended dev, test, merge and research runs; chat and controller sessions are not counted">
                <span className="whitespace-nowrap">{runsSub(sum)}</span>
                {testTasksSub(sum) ? (
                  <span
                    title={`${sum.test_tasks!.tasks} tasks verified or rejected in ${sum.test_tasks!.runs} ended test runs`}
                  >
                    {' · '}
                    <span className="whitespace-nowrap">{testTasksSub(sum)}</span>
                  </span>
                ) : null}
              </span>
            ) : null
          }
          wrap
        />
        <Kpi
          label="Average run"
          value={sum ? shortDuration(sum.timed ? sum.duration_ms / sum.timed : null) : '…'}
          sub={
            sum ? (
              <span title="Ended runs and sessions with a start and an end time">
                {`${sum.timed} timed run${sum.timed === 1 ? '' : 's'}`}
              </span>
            ) : null
          }
        />
      </div>
      <UsageChart
        report={report.data}
        error={report.error}
        metric={metric}
        onMetric={(m) => set('metric', m === 'cost' ? null : m)}
        split={split}
        onSplit={(on) => set('split', on ? 'account' : null)}
        range={range}
      />
      {/* Per account: limit windows, plan, capacity, forecast and their history (VM-1008). */}
      <AccountsSection range={range} />
      {/* Per node: CPU, memory used vs reserved by runs, disk and runs, with the runs behind a bucket (VM-1011). */}
      <NodesSection range={range} />
      {/* Side by side on wide screens: a full 1240 px row left ~750 px between a name and its numbers (VM-433). */}
      <div className="grid min-w-0 items-start gap-3 min-[1600px]:grid-cols-2">
        <Breakdown
          breakdown={breakdown}
          onBreakdown={(b) => set('by', b === 'project' ? null : b)}
          since={since}
          project={project}
        />
        <TopRuns since={since} project={project} />
      </div>
      {/* Where the money goes: work vs sessions, by project/mode/lane/milestone, top tasks and runs (VM-1009). */}
      <SpendSection since={since} project={project} />
      {/* Cache share and savings, wasted spend, cost per finished task and throughput (VM-1010). */}
      <EfficiencySection since={since} project={project} />
    </div>
  );
}

/** ISO start of the range, rounded to the minute (stable query keys). */
export function sinceFor(range: UsageRange, now = Date.now()): string {
  const minute = Math.floor(now / 60_000) * 60_000;
  return new Date(minute - RANGE_MS[range]).toISOString();
}

function UsageChart({
  report,
  error,
  metric,
  onMetric,
  split,
  onSplit,
  range,
}: {
  report: UsageReport | undefined;
  error: unknown;
  metric: Metric;
  onMetric: (m: Metric) => void;
  split: boolean;
  onSplit: (on: boolean) => void;
  range: UsageRange;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const accounts = useAccounts().data ?? [];
  const buckets = report ? usageBuckets(report) : [];
  const value = (b: UsageBucket) => (metric === 'cost' ? b.cost : b.tokens);
  const part = (b: UsageBucket, key: string) => {
    const a = b.byAccount[key];
    return a ? (metric === 'cost' ? a.cost : a.tokens) : 0;
  };
  // Accounts with a non-zero share of the shown metric (a cost chart leaves out accounts without priced usage).
  const series = split
    ? accountSeries(
        buckets.flatMap((b) => Object.keys(b.byAccount).filter((k) => part(b, k) > 0)),
        accounts,
      )
    : [];
  const fmt = (n: number) => (metric === 'cost' ? usd(n) : tokens(n));
  const max = Math.max(0, ...buckets.map(value));
  const total = buckets.reduce((s, b) => s + value(b), 0);
  const shown = hover !== null ? buckets.find((b) => b.at === hover) : undefined;
  const by = report?.by ?? 'hour';
  const unit = by === 'day' ? 'day' : 'hour';
  return (
    <Card>
      <CardHeader
        title={`${metric === 'cost' ? 'Cost' : 'Tokens'} per ${unit} · ${RANGE_LABEL[range]}`}
        right={
          <span className="flex items-center gap-1.5">
            <Chip active={metric === 'cost'} onClick={() => onMetric('cost')}>
              Cost
            </Chip>
            <Chip active={metric === 'tokens'} onClick={() => onMetric('tokens')}>
              Tokens
            </Chip>
            <span className="mx-0.5 h-4 w-px bg-bd" aria-hidden="true" />
            <Chip active={split} onClick={() => onSplit(!split)}>
              By account
            </Chip>
          </span>
        }
      />
      {error ? (
        <Note tone="red">{errorMessage(error)}</Note>
      ) : !report ? (
        <Note>Loading…</Note>
      ) : total === 0 ? (
        <Note>{metric === 'cost' ? 'No priced usage in this range.' : 'No token usage in this range.'}</Note>
      ) : (
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <div
            className="flex h-5 items-baseline justify-between gap-3 font-mono text-[12px] text-tx2"
            aria-live="polite"
          >
            {shown ? (
              <span className="truncate">
                {bucketLabel(shown.at, by)} · <span className="text-tx">{fmt(value(shown))}</span>
                {metric === 'cost' ? ` · ${tokens(shown.tokens)} tok` : ` · ${usd(shown.cost)}`}
                {shown.unpriced ? ` · ${shown.unpriced} unpriced` : ''}
                {split
                  ? series
                      .filter((s) => part(shown, s.key) > 0)
                      .map((s) => ` · ${s.label} ${fmt(part(shown, s.key))}`)
                      .join('')
                  : ''}
              </span>
            ) : (
              <span className="truncate">
                total <span className="text-tx">{fmt(total)}</span>
              </span>
            )}
            <span className="shrink-0 text-tx3">max {fmt(max)}</span>
          </div>
          <div
            className="flex h-[160px] items-end gap-[2px] border-b border-bd"
            role="img"
            aria-label={`${metric === 'cost' ? 'Cost' : 'Tokens'} per ${unit}, last ${RANGE_LABEL[range]}: ${fmt(total)} in total, at most ${fmt(max)} per ${unit}`}
            onMouseLeave={() => setHover(null)}
          >
            {buckets.map((b) => (
              <div
                key={b.at}
                className={`flex h-full min-w-0 flex-1 items-end ${hover === b.at ? 'bg-s2' : ''}`}
                onMouseEnter={() => setHover(b.at)}
                title={`${bucketLabel(b.at, by)}: ${fmt(value(b))}`}
              >
                {value(b) > 0 && split ? (
                  // Stacked per account, the first series at the bottom (VM-740).
                  <span
                    className="flex w-full flex-col-reverse overflow-hidden rounded-t-[4px]"
                    style={{
                      height: `${(value(b) / max) * 100}%`,
                      minHeight: 2,
                      opacity: hover === null || hover === b.at ? 1 : 0.55,
                    }}
                  >
                    {series.map((s) =>
                      part(b, s.key) > 0 ? (
                        <span
                          key={s.key || 'none'}
                          data-account={s.key}
                          className="block w-full shrink-0"
                          style={{ height: `${(part(b, s.key) / value(b)) * 100}%`, background: s.color }}
                        />
                      ) : null,
                    )}
                  </span>
                ) : value(b) > 0 ? (
                  <span
                    className="block w-full rounded-t-[4px]"
                    style={{
                      height: `${(value(b) / max) * 100}%`,
                      minHeight: 2,
                      background: 'var(--blue)',
                      opacity: hover === null || hover === b.at ? 1 : 0.55,
                    }}
                  />
                ) : null}
              </div>
            ))}
          </div>
          <div className="flex justify-between font-mono text-[11px] text-tx3">
            <span>{bucketLabel(buckets[0]!.at, by)}</span>
            <span>{bucketLabel(buckets[Math.floor(buckets.length / 2)]!.at, by)}</span>
            <span>{bucketLabel(buckets.at(-1)!.at, by)}</span>
          </div>
          {split ? (
            <div className="pt-1 text-[12px] text-tx2">
              <AccountLegend series={series} />
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}

const BREAKDOWN_LABEL: Record<UsageBreakdown, string> = {
  project: 'Projects',
  model: 'Models',
  account: 'Accounts',
  task: 'Tasks',
};

const TH = 'px-3 py-2 text-left text-[12px] font-medium text-tx3';
const TD = 'px-3 py-2 align-middle';
const NUM = 'text-right font-mono tabular-nums';

function Breakdown({
  breakdown,
  onBreakdown,
  since,
  project,
}: {
  breakdown: UsageBreakdown;
  onBreakdown: (b: UsageBreakdown) => void;
  since: string;
  project: string | null;
}) {
  const stats = useStats(breakdown, since, project);
  const projectMap = useProjectMap();
  const accounts = useAccounts().data ?? [];
  const groups = [...(stats.data?.groups ?? [])].sort((a, b) => b.cost_usd - a.cost_usd || b.runs - a.runs);
  const top = groups.slice(0, ROWS);
  const tasks = useTasks(breakdown === 'task' ? top.flatMap((g) => (g.key.task_id ? [g.key.task_id] : [])) : []);
  // Ids in mono (DESIGN §6, VM-433): model names and task keys, like the model in Most expensive runs.
  const name = (
    g: RunGroup,
  ): {
    text: string;
    sub: string | null;
    href: string | null;
    color?: number | undefined;
    mono?: boolean;
    key?: string;
  } => {
    const k = g.key;
    if (breakdown === 'model')
      return { text: k.model ?? 'unknown', sub: k.provider ?? null, href: null, mono: k.model !== null };
    if (breakdown === 'project') {
      const p = k.project_id ? projectMap.get(k.project_id) : undefined;
      return {
        text: p ? (p.internal ? 'Global controller' : p.name) : (k.project_id?.slice(-6) ?? '—'),
        sub: p && !p.internal ? p.slug : null,
        href: p ? (p.internal ? '/controller' : `/projects/${encodeURIComponent(p.slug)}`) : null,
      };
    }
    if (breakdown === 'account') {
      const a = accounts.find((x) => x.id === k.account_id);
      return {
        text: k.account_id ? (a?.name ?? k.account_id.slice(-6)) : 'No account',
        sub: a?.provider ?? null,
        href: k.account_id ? '/integrations/ai' : null,
        color: a?.color,
      };
    }
    if (!k.task_id) return { text: 'No task', sub: 'runs without a task', href: null };
    const t = tasks.get(k.task_id);
    const p = t ? projectMap.get(t.project_id) : undefined;
    return {
      text: t ? t.title : k.task_id.slice(-6),
      ...(t ? { key: t.key } : { mono: true }),
      sub: null,
      href: t && p ? `/projects/${encodeURIComponent(p.slug)}/board?task=${encodeURIComponent(t.key)}` : null,
    };
  };
  return (
    <Card>
      <CardHeader
        title="Breakdown"
        right={
          <span className="text-tx3">
            {stats.data ? `${groups.length} ${groups.length === 1 ? 'group' : 'groups'}` : ''}
          </span>
        }
      />
      <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto px-4 pt-3 ${SCROLL_FADE}`}>
        {USAGE_BREAKDOWNS.map((b) => (
          <Chip key={b} active={breakdown === b} onClick={() => onBreakdown(b)}>
            {BREAKDOWN_LABEL[b]}
          </Chip>
        ))}
      </div>
      {stats.error ? (
        <Note tone="red">{errorMessage(stats.error)}</Note>
      ) : !stats.data ? (
        <Note>Loading…</Note>
      ) : groups.length === 0 ? (
        <Note>No runs in this range.</Note>
      ) : (
        <div className="overflow-x-auto px-1 pb-2">
          <table className="w-full min-w-0 table-fixed border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-bd">
                <th className={`${TH} w-auto`}>{BREAKDOWN_LABEL[breakdown].slice(0, -1)}</th>
                <th className={`${TH} w-[64px] text-right`}>Runs</th>
                <th className={`${TH} w-[84px] text-right max-md:hidden`}>Succeeded</th>
                <th className={`${TH} w-[84px] text-right max-md:hidden`}>Tokens</th>
                <th className={`${TH} w-[84px] text-right`}>Cost</th>
                <th className={`${TH} w-[92px] text-right max-md:hidden`}>Avg time</th>
              </tr>
            </thead>
            <tbody>
              {top.map((g) => {
                const n = name(g);
                return (
                  <tr key={JSON.stringify(g.key)} className="border-b border-bd last:border-b-0">
                    <td className={`${TD} min-w-0`}>
                      <div className="flex min-w-0 items-center gap-1.5" title={n.key ? `${n.key} ${n.text}` : n.text}>
                        {n.color !== undefined ? <AccountDot color={n.color} /> : null}
                        {n.key ? <span className="shrink-0 font-mono text-[12px] text-tx2">{n.key}</span> : null}
                        {n.href ? (
                          <Link
                            to={n.href}
                            className={`min-w-0 truncate hover:underline ${n.mono ? 'font-mono text-[12px]' : ''}`}
                          >
                            {n.text}
                          </Link>
                        ) : (
                          <span className={`min-w-0 truncate ${n.mono ? 'font-mono text-[12px]' : ''}`}>{n.text}</span>
                        )}
                      </div>
                      {n.sub ? <div className="truncate text-[12px] text-tx3">{n.sub}</div> : null}
                    </td>
                    <td className={`${TD} ${NUM}`}>{g.runs}</td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>{successRate(g)}</td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(totalTokens(g))}</td>
                    <td className={`${TD} ${NUM}`}>{usd(g.cost_usd)}</td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>
                      {shortDuration(g.timed ? g.duration_ms / g.timed : null)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {groups.length > ROWS ? (
            <p className="px-3 pt-2 text-[12px] text-tx3">
              The {ROWS} most expensive of {groups.length}.
            </p>
          ) : null}
        </div>
      )}
    </Card>
  );
}

function runDuration(r: Pick<Run, 'started_at' | 'ended_at'>): number | null {
  if (!r.started_at || !r.ended_at) return null;
  return Date.parse(r.ended_at) - Date.parse(r.started_at);
}

/** The most expensive runs of the range (of its newest 200). */
function TopRuns({ since, project }: { since: string; project: string | null }) {
  const runs = useRecentRuns(since, project);
  const projectMap = useProjectMap();
  const top = [...(runs.data ?? [])]
    .filter((r) => r.usage.cost_usd > 0 || totalTokens(r.usage) > 0)
    .sort((a, b) => b.usage.cost_usd - a.usage.cost_usd || totalTokens(b.usage) - totalTokens(a.usage))
    .slice(0, 10);
  return (
    <Card>
      <CardHeader
        title="Most expensive runs"
        right={runs.data && runs.data.length >= 200 ? <span className="text-tx3">of the newest 200</span> : null}
      />
      {runs.error ? (
        <Note tone="red">{errorMessage(runs.error)}</Note>
      ) : !runs.data ? (
        <Note>Loading…</Note>
      ) : top.length === 0 ? (
        <Note>No runs with usage in this range.</Note>
      ) : (
        <ul className="divide-y divide-bd">
          {top.map((r) => {
            const p = projectMap.get(r.project_id);
            const href = runHref(p, r.id);
            const label = (
              <>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <ModePill mode={r.mode} />
                  {/* The project's name, as in Breakdown and the sidebar (VM-433). */}
                  <span className="truncate">
                    {p ? (p.internal ? 'Global controller' : p.name) : r.project_id.slice(-6)}
                  </span>
                  <span className="truncate font-mono text-[12px] text-tx3 max-md:hidden">{r.model}</span>
                </span>
                {/* Fixed columns, so durations, tokens, costs and statuses line up row to row (VM-433). */}
                <span className="flex shrink-0 items-center gap-3 font-mono text-[12px] tabular-nums">
                  <span className="w-[56px] text-right text-tx3 max-md:hidden">{shortDuration(runDuration(r))}</span>
                  <span className="w-[52px] text-right text-tx2">{tokens(totalTokens(r.usage))}</span>
                  <span className="w-[64px] text-right">{usd(r.usage.cost_usd)}</span>
                  <span className="w-[84px] max-md:hidden">
                    <StatusPill status={r.status} />
                  </span>
                  {/* Phones keep the outcome as a coloured dot (VM-433). */}
                  <span
                    className="size-2 shrink-0 rounded-full md:hidden"
                    style={{ background: toneVar(statusTone(r.status) === 'tx2' ? 'tx3' : statusTone(r.status)) }}
                    title={r.status.replace(/_/g, ' ')}
                    role="img"
                    aria-label={r.status.replace(/_/g, ' ')}
                  />
                </span>
              </>
            );
            const cls = 'flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-[13px]';
            return (
              <li key={r.id}>
                {href ? (
                  <Link to={href} className={`${cls} hover:bg-s2`}>
                    {label}
                  </Link>
                ) : (
                  <div className={cls}>{label}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
