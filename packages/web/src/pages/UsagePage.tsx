/**
 * Usage (SPEC §15 Metrics, task VM-309 of VM-8): tokens, cost, duration and success over a range (24 h, 7 d, 30 d),
 * optionally for one project — KPI tiles, cost or tokens over time (`GET /usage`), breakdowns by project, model,
 * account and task (`GET /runs/stats`) and the most expensive runs (`GET /runs`). Range, project, metric, breakdown
 * and the chart's split by account (VM-740, `GET /usage?group=account`) live in the URL.
 *
 * Simple mode (VM-2205, research VM-2180 E §1) answers "how much have I spent, and am I near my limits": Cost, Runs and
 * Tasks done, the cost chart without the account split, the account limits, the cost by project (runs and cost) and the
 * most expensive tasks, with Tokens, the spend on failed work, the cost per finished task and the per-day chart in one
 * Details fold. Nodes, Average run, Cache reads, the run lists, the second cost table, Run ends, the other breakdowns
 * and the CSV buttons are expert only.
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import type { Account, Project, Run, RunGroup, RunStats, Task, UsageReport } from '@vibem/shared';
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { tokens, usd } from '../ui/format.js';
import {
  Card,
  CardHeader,
  Chip,
  Kpi,
  ModePill,
  Note,
  RunStatusPill,
  SCROLL_FADE,
  statusTone,
  toneVar,
} from '../ui/kit.js';
import { runHref, useProjectMap, useProjects } from '../ui/projects.js';
import { AccountDot } from '../ui/accountColors.js';
import { AccountsSection } from './usage/AccountsSection.js';
import { EfficiencyDetails, EfficiencySection, TasksDoneKpi } from './usage/EfficiencySection.js';
import { NodesSection } from './usage/NodesSection.js';
import { SpendSection } from './usage/SpendSection.js';
import { AccountLegend, accountKey, accountSeries } from '../ui/usageAccounts.js';
import { CsvButton, csvName, type CsvCell } from '../ui/csv.js';
import {
  Delta,
  PERIOD_LABEL,
  USAGE_PERIODS,
  dayKey,
  historyQuery,
  movingWindow,
  periodOf,
  periodSlug,
  previousLabel,
  previousOf,
  windowQuery,
  type UsagePeriod,
  type UsageWindow,
} from './usage/period.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { OnDemand, useKitMode } from '../ui/simple.js';

export const USAGE_RANGES = ['24h', '7d', '30d'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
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

/** The axis label of a bucket: days are UTC days, so named in UTC (VM-2540); hours in the browser's time zone. */
export function bucketLabel(at: number, by: UsageReport['by']): string {
  const d = new Date(at);
  if (by === 'day') return d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Start of the chart's window: presets aligned to whole buckets ({@link rangeStart}), today and custom periods from
 * their first day.
 */
export function chartStart(period: Pick<UsagePeriod, 'key' | 'since'>, now = Date.now()): string {
  return period.key === '24h' || period.key === '7d' || period.key === '30d'
    ? rangeStart(period.key, now)
    : period.since;
}

/** The chart's window and the one of the same length before it (for its total's delta). */
export function chartWindows(
  period: Pick<UsagePeriod, 'key' | 'since' | 'until'> & { id?: string },
  now = Date.now(),
): { cur: UsageWindow; prev: UsageWindow } {
  const since = chartStart(period, now);
  const start = Date.parse(since);
  const end = period.until ? Date.parse(period.until) : Math.floor(now / 60_000) * 60_000;
  return {
    cur: { since, until: period.until, ...(period.id ? { id: `chart ${period.id}` } : {}) },
    prev: {
      since: new Date(start - (end - start)).toISOString(),
      until: since,
      ...(period.id ? { id: `chart before ${period.id}` } : {}),
    },
  };
}

function useUsageReport(
  win: UsageWindow,
  by: UsagePeriod['by'],
  project: string | null,
  byAccount: boolean,
  enabled = true,
) {
  return useQuery({
    queryKey: ['usage', 'page', win.since, win.until, by, project, byAccount],
    queryFn: async () =>
      (await api.ops.getUsage({
        query: {
          ...windowQuery(win),
          by,
          ...(project ? { project } : {}),
          ...(byAccount ? { group: 'account' } : {}),
        } as never,
      })) as UsageReport,
    refetchInterval: win.until ? false : 60_000,
    ...movingWindow(win, by, project, byAccount),
    enabled,
  });
}

function useStats(breakdown: UsageBreakdown, win: UsageWindow, project: string | null, enabled = true) {
  return useQuery({
    queryKey: ['runs', 'stats', 'usage-page', breakdown, win.since, win.until, project],
    queryFn: async () =>
      (await api.ops.getRunStats({
        query: { group_by: GROUP_BY[breakdown], ...windowQuery(win), ...(project ? { project } : {}) } as never,
      })) as RunStats,
    refetchInterval: win.until ? false : 60_000,
    ...movingWindow(win, breakdown, project),
    enabled,
  });
}

function useRecentRuns(win: UsageWindow, project: string | null) {
  return useQuery({
    queryKey: ['runs', 'usage-page', win.since, win.until, project],
    queryFn: async () =>
      (
        await api.ops.listRuns({
          query: { ...windowQuery(win), limit: 200, ...(project ? { project } : {}) } as never,
        })
      ).items as Run[],
    refetchInterval: win.until ? false : 60_000,
    ...movingWindow(win, project),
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

// ── Project scope (VM-1989) ───────────────────────────────────────────────────────────────────────────────────────

type ScopeState = 'all' | 'listed' | 'loading' | 'unlisted' | 'unknown';

/**
 * What the project filter of the URL is, against the project list: none (all), one of the list, the list still
 * loading or failed (unlisted: the data is filtered, the selector cannot name it) or a slug the list lacks (unknown).
 */
export function projectScope(
  project: string | null,
  projects: readonly Pick<Project, 'slug' | 'name'>[] | undefined,
  error: unknown,
): ScopeState {
  if (!project) return 'all';
  if (projects?.some((p) => p.slug === project)) return 'listed';
  if (projects) return 'unknown';
  return error ? 'unlisted' : 'loading';
}

/** The project selector: the selected scope stays explicit when the list is missing or lacks it (VM-1989). */
export function ProjectScope({
  project,
  projects,
  error,
  onChange,
}: {
  project: string | null;
  projects: readonly Pick<Project, 'id' | 'slug' | 'name'>[] | undefined;
  error: unknown;
  onChange: (slug: string | null) => void;
}) {
  const state = projectScope(project, projects, error);
  return (
    <select
      aria-label="Project"
      value={project ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className="h-8 w-[240px] max-w-full min-w-0 truncate rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11 md:ml-auto"
    >
      <option value="">All projects</option>
      {project && state !== 'listed' ? (
        <option value={project}>{state === 'unknown' ? `${project} (not found)` : project}</option>
      ) : null}
      {(projects ?? []).map((p) => (
        <option key={p.id} value={p.slug}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

/** Says why the selector cannot name the scope — the list failed, or the slug is not a project — with a way out. */
export function ProjectScopeNote({
  project,
  projects,
  error,
  onClear,
}: {
  project: string | null;
  projects: readonly Pick<Project, 'slug' | 'name'>[] | undefined;
  error: unknown;
  onClear: () => void;
}) {
  const state = projectScope(project, projects, error);
  const message =
    state === 'unknown'
      ? `No project “${project}”: nothing matches this filter.`
      : error
        ? `Could not load the project list: ${errorMessage(error).replace(/[.\s]+$/, '')}.${project ? ` Showing usage of “${project}” only.` : ''}`
        : null;
  if (!message) return null;
  return (
    <p
      role="alert"
      data-testid="usage-project-note"
      className="-mt-1 text-[12px] break-words"
      style={{ color: toneVar(state === 'unknown' ? 'yellow' : 'red') }}
    >
      {message}
      {project ? (
        <>
          {' '}
          <button type="button" className="text-blue hover:underline max-md:py-2" onClick={onClear}>
            Show all projects
          </button>
        </>
      ) : null}
    </p>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function UsagePage() {
  const [params, setParams] = useLiveSearchParams();
  const simple = useKitMode() === 'simple';
  // One period for the whole page and the one of the same length before it (VM-1012).
  const period = periodOf(params);
  const prev = previousOf(period);
  const vs = previousLabel(period);
  // Simple mode: by project only, and the chart is never split by account (VM-2205).
  const breakdown =
    !simple && (USAGE_BREAKDOWNS as readonly string[]).includes(params.get('by') ?? '')
      ? (params.get('by') as UsageBreakdown)
      : 'project';
  const metric: Metric = params.get('metric') === 'tokens' ? 'tokens' : 'cost';
  const project = params.get('project');
  const split = !simple && params.get('split') === 'account';
  // Changes build on the live URL: From then To typed fast keeps both (VM-1307, VM-1461).
  const set = (k: string, v: string | null, more: Record<string, string | null> = {}) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, val] of Object.entries({ [k]: v, ...more })) {
          if (val === null) next.delete(key);
          else next.set(key, val);
        }
        return next;
      },
      { replace: true },
    );
  const projectList = useProjects();
  // VM-2085: no per-project request before the list knows the slug, none at all for a slug it lacks (a stale link).
  const scope = projectScope(project, projectList.data, projectList.error);
  const ready = scope !== 'loading' && scope !== 'unknown';
  const totals = useStats('project', period, project, ready);
  const sum = totals.data ? sumGroups(totals.data.groups) : null;
  const prevTotals = useStats('project', prev, project, ready);
  const prevSum = prevTotals.data ? sumGroups(prevTotals.data.groups) : null;
  const chart = chartWindows(period);
  const report = useUsageReport(chart.cur, period.by, project, split, ready);
  const prevReport = useUsageReport(chart.prev, period.by, project, false, ready);
  const avg = (g: typeof sum) => (g && g.timed ? g.duration_ms / g.timed : null);
  const slug = periodSlug(period);
  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto ${SCROLL_FADE}`} aria-label="Period">
          {USAGE_PERIODS.map((r) => (
            <Chip
              key={r}
              active={period.key === r}
              onClick={() =>
                r === 'custom'
                  ? set('range', 'custom', { from: period.from, to: period.to })
                  : set('range', r === '7d' ? null : r, { from: null, to: null })
              }
            >
              {PERIOD_LABEL[r]}
            </Chip>
          ))}
        </div>
        {period.key === 'custom' ? (
          <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx2">
            <input
              type="date"
              aria-label="From"
              value={period.from}
              max={period.to}
              onChange={(e) => e.target.value && set('from', e.target.value)}
              className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] text-tx max-md:h-11"
            />
            <span aria-hidden="true">–</span>
            <input
              type="date"
              aria-label="To"
              value={period.to}
              min={period.from}
              max={dayKey(Date.now())}
              onChange={(e) => e.target.value && set('to', e.target.value)}
              className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] text-tx max-md:h-11"
            />
          </div>
        ) : null}
        <ProjectScope
          project={project}
          projects={projectList.data}
          error={projectList.error}
          onChange={(slug) => set('project', slug)}
        />
      </div>
      <p className="-mt-1 text-[12px] text-tx3" data-testid="usage-period">
        {`${period.key === 'today' ? 'Today' : period.key === 'custom' ? period.label : `Last ${period.label}`} · changes compared with ${vs}`}
      </p>
      <ProjectScopeNote
        project={project}
        projects={projectList.data}
        error={projectList.error}
        onClear={() => set('project', null)}
      />
      {/* The note above is the whole page for a slug that is no project; the list loading is one line (VM-2085). */}
      {scope === 'loading' ? <Note>Loading…</Note> : null}
      {ready && simple ? (
        <>
          {totals.error ? <Note tone="red">{errorMessage(totals.error)}</Note> : null}
          <div className="grid grid-cols-3 gap-3 max-lg:grid-cols-2" data-testid="usage-kpis">
            <Kpi
              label="Cost"
              value={sum ? usd(sum.cost_usd) : '…'}
              delta={<Delta cur={sum?.cost_usd} prev={prevSum?.cost_usd} format={usd} good="down" vs={vs} />}
              sub={report.data?.totals.unpriced ? `excl. ${report.data.totals.unpriced} unpriced` : null}
            />
            <Kpi
              label="Runs"
              value={sum ? sum.runs : '…'}
              delta={<Delta cur={sum?.runs} prev={prevSum?.runs} format={String} vs={vs} />}
              sub={
                sum ? (
                  <span title="Ended dev, test, merge and research runs; chat and controller sessions are not counted">
                    {runsSub(sum)}
                  </span>
                ) : null
              }
              wrap
            />
            <TasksDoneKpi win={period} prev={prev} vs={vs} project={project} />
          </div>
          <UsageChart
            report={report.data}
            prevReport={prevReport.data}
            error={report.error}
            metric={metric}
            onMetric={(m) => set('metric', m === 'cost' ? null : m)}
            split={false}
            onSplit={() => undefined}
            period={period}
            vs={vs}
          />
          <AccountsSection query={historyQuery(period)} slug={slug} />
          <div className="grid min-w-0 items-start gap-3 min-[1100px]:grid-cols-2">
            <Breakdown
              breakdown="project"
              onBreakdown={() => undefined}
              win={period}
              prev={prev}
              vs={vs}
              slug={slug}
              project={project}
            />
            {/* Simple mode renders only its most expensive tasks. */}
            <SpendSection win={period} prev={prev} vs={vs} slug={slug} project={project} />
          </div>
          <OnDemand label="Details">
            <EfficiencyDetails
              win={period}
              prev={prev}
              vs={vs}
              slug={slug}
              project={project}
              lead={
                <Kpi
                  label="Tokens"
                  value={sum ? tokens(totalTokens(sum)) : '…'}
                  delta={
                    <Delta
                      cur={sum ? totalTokens(sum) : null}
                      prev={prevSum ? totalTokens(prevSum) : null}
                      format={tokens}
                      vs={vs}
                    />
                  }
                  sub={sum ? tokenParts(sum).join(' · ') : null}
                  wrap
                />
              }
            />
          </OnDemand>
        </>
      ) : ready ? (
        <>
          {totals.error ? <Note tone="red">{errorMessage(totals.error)}</Note> : null}
          <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2" data-testid="usage-kpis">
            <Kpi
              label="Cost"
              value={sum ? usd(sum.cost_usd) : '…'}
              delta={<Delta cur={sum?.cost_usd} prev={prevSum?.cost_usd} format={usd} good="down" vs={vs} />}
              sub={report.data?.totals.unpriced ? `excl. ${report.data.totals.unpriced} unpriced` : 'priced usage'}
            />
            <Kpi
              label="Tokens"
              value={sum ? tokens(totalTokens(sum)) : '…'}
              delta={
                <Delta
                  cur={sum ? totalTokens(sum) : null}
                  prev={prevSum ? totalTokens(prevSum) : null}
                  format={tokens}
                  vs={vs}
                />
              }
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
              delta={<Delta cur={sum?.runs} prev={prevSum?.runs} format={String} vs={vs} />}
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
              value={sum ? shortDuration(avg(sum)) : '…'}
              delta={
                sum && prevSum && avg(sum) !== null && avg(prevSum) !== null ? (
                  <Delta cur={avg(sum)} prev={avg(prevSum)} format={shortDuration} vs={vs} />
                ) : null
              }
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
            prevReport={prevReport.data}
            error={report.error}
            metric={metric}
            onMetric={(m) => set('metric', m === 'cost' ? null : m)}
            split={split}
            onSplit={(on) => set('split', on ? 'account' : null)}
            period={period}
            vs={vs}
          />
          {/* Per account: limit windows, plan, capacity, forecast and their history (VM-1008). */}
          <AccountsSection query={historyQuery(period)} slug={slug} />
          {/* Per node: CPU, memory used vs reserved by runs, disk and runs, with the runs behind a bucket (VM-1011). */}
          <NodesSection query={historyQuery(period)} slug={slug} />
          {/* Side by side on wide screens: a full 1240 px row left ~750 px between a name and its numbers (VM-433). */}
          <div className="grid min-w-0 items-start gap-3 min-[1600px]:grid-cols-2">
            <Breakdown
              breakdown={breakdown}
              onBreakdown={(b) => set('by', b === 'project' ? null : b)}
              win={period}
              prev={prev}
              vs={vs}
              slug={slug}
              project={project}
            />
            <TopRuns win={period} slug={slug} project={project} />
          </div>
          {/* Where the money goes: work vs sessions, by project/mode/lane/milestone, top tasks and runs (VM-1009). */}
          <SpendSection win={period} prev={prev} vs={vs} slug={slug} project={project} />
          {/* Cache share and savings, wasted spend, cost per finished task and throughput (VM-1010). */}
          <EfficiencySection win={period} prev={prev} vs={vs} slug={slug} project={project} />
        </>
      ) : null}
    </div>
  );
}

/** ISO start of the range, rounded to the minute (stable query keys). */
export function sinceFor(range: UsageRange, now = Date.now()): string {
  const minute = Math.floor(now / 60_000) * 60_000;
  return new Date(minute - RANGE_MS[range]).toISOString();
}

/** The chart's buckets as CSV rows: time, cost, tokens, unpriced and — split — cost and tokens per account. */
export function chartCsv(
  buckets: readonly UsageBucket[],
  series: readonly { key: string; label: string }[],
): CsvCell[][] {
  const header: CsvCell[] = ['bucket_start', 'cost_usd', 'tokens', 'unpriced'];
  for (const s of series) header.push(`${s.label} cost_usd`, `${s.label} tokens`);
  return [
    header,
    ...buckets.map((b) => {
      const row: CsvCell[] = [new Date(b.at).toISOString(), round6(b.cost), b.tokens, b.unpriced];
      for (const s of series) row.push(round6(b.byAccount[s.key]?.cost ?? 0), b.byAccount[s.key]?.tokens ?? 0);
      return row;
    }),
  ];
}

/** Costs in CSV without float noise. */
export const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function UsageChart({
  report,
  prevReport,
  error,
  metric,
  onMetric,
  split,
  onSplit,
  period,
  vs,
}: {
  report: UsageReport | undefined;
  prevReport: UsageReport | undefined;
  error: unknown;
  metric: Metric;
  onMetric: (m: Metric) => void;
  split: boolean;
  onSplit: (on: boolean) => void;
  period: UsagePeriod;
  vs: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const simple = useKitMode() === 'simple';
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
  const prevTotal = prevReport
    ? metric === 'cost'
      ? prevReport.totals.cost_usd
      : totalTokens(prevReport.totals)
    : null;
  const shown = hover !== null ? buckets.find((b) => b.at === hover) : undefined;
  // The period's own bucket until the report is there (VM-2085: '7 days' read 'Cost per hour' while loading).
  const by = report?.by ?? period.by;
  const unit = by === 'day' ? 'day' : 'hour';
  return (
    <Card>
      <CardHeader
        title={`${metric === 'cost' ? 'Cost' : 'Tokens'} per ${unit} · ${period.label}`}
        wrap
        right={
          <span className="flex flex-wrap items-center gap-1.5">
            <Chip active={metric === 'cost'} onClick={() => onMetric('cost')}>
              Cost
            </Chip>
            <Chip active={metric === 'tokens'} onClick={() => onMetric('tokens')}>
              Tokens
            </Chip>
            {/* Simple mode: the Accounts card answers per account (VM-2205). */}
            {simple ? null : (
              <>
                <span className="mx-0.5 h-4 w-px bg-bd" aria-hidden="true" />
                <Chip active={split} onClick={() => onSplit(!split)}>
                  By account
                </Chip>
              </>
            )}
            <CsvButton
              what={`${metric === 'cost' ? 'cost' : 'tokens'} per ${unit}`}
              name={csvName('usage', 'chart', 'per', unit, periodSlug(period))}
              rows={report ? () => chartCsv(buckets, series) : null}
            />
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
              <span className="flex min-w-0 items-baseline gap-2 truncate">
                <span>
                  total <span className="text-tx">{fmt(total)}</span>
                </span>
                <Delta
                  cur={total}
                  prev={prevTotal}
                  format={fmt}
                  good={metric === 'cost' ? 'down' : undefined}
                  vs={vs}
                />
              </span>
            )}
            <span className="shrink-0 text-tx3">max {fmt(max)}</span>
          </div>
          <div
            className="flex h-[160px] items-end gap-[2px] border-b border-bd"
            role="img"
            aria-label={`${metric === 'cost' ? 'Cost' : 'Tokens'} per ${unit}, ${period.label}: ${fmt(total)} in total, at most ${fmt(max)} per ${unit}`}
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
            {axisBuckets(buckets).map((b) => (
              <span key={b.at}>{bucketLabel(b.at, by)}</span>
            ))}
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

const TH = 'px-3 py-2 text-start text-[12px] font-medium text-tx3';
// Phones: 44 px rows, so each row's link keeps its whole VM-367 hit area (VM-1872).
const TD = 'px-3 py-2 align-middle max-md:py-3.5';
const NUM = 'text-right font-mono tabular-nums';
/** A breakdown row's name: one truncated line on desktop (hover title), wrapped whole on phones (no hover, VM-2063). */
const NAME = 'truncate max-md:whitespace-normal max-md:[overflow-wrap:anywhere]';

function Breakdown({
  breakdown,
  onBreakdown,
  win,
  prev,
  vs,
  slug,
  project,
}: {
  breakdown: UsageBreakdown;
  onBreakdown: (b: UsageBreakdown) => void;
  win: UsageWindow;
  prev: UsageWindow;
  vs: string;
  slug: string;
  project: string | null;
}) {
  const stats = useStats(breakdown, win, project);
  const prevStats = useStats(breakdown, prev, project);
  // Simple mode (VM-2205): projects only, with runs and cost; no tabs, count, slugs or analytics columns.
  const simple = useKitMode() === 'simple';
  // The previous period's cost per group (VM-1012); a group it lacks cost nothing then.
  const prevCost = prevStats.data
    ? new Map(prevStats.data.groups.map((g) => [JSON.stringify(g.key), g.cost_usd]))
    : null;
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
        text: p ? (p.internal ? 'Controller' : p.name) : (k.project_id?.slice(-6) ?? '—'),
        sub: p && !p.internal && !simple ? p.slug : null,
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
          <>
            {simple ? null : (
              <span className="text-tx3">
                {stats.data ? `${groups.length} ${groups.length === 1 ? 'group' : 'groups'}` : ''}
              </span>
            )}
            <CsvButton
              what={`the breakdown by ${breakdown}`}
              name={csvName('usage', 'breakdown', breakdown, slug)}
              rows={
                stats.data
                  ? () => [
                      [
                        BREAKDOWN_LABEL[breakdown].slice(0, -1).toLowerCase(),
                        'id',
                        'runs',
                        'succeeded',
                        'failed',
                        'tokens',
                        'cost_usd',
                        'previous_cost_usd',
                        'avg_duration_s',
                      ],
                      ...groups.map((g) => {
                        const n = name(g);
                        return [
                          n.key ? `${n.key} ${n.text}` : n.text,
                          Object.values(g.key).filter(Boolean).join('/'),
                          g.runs,
                          g.succeeded,
                          g.failed,
                          totalTokens(g),
                          round6(g.cost_usd),
                          prevCost ? round6(prevCost.get(JSON.stringify(g.key)) ?? 0) : null,
                          g.timed ? Math.round(g.duration_ms / g.timed / 1000) : null,
                        ];
                      }),
                    ]
                  : null
              }
            />
          </>
        }
      />
      {simple ? null : (
        <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto px-4 pt-3 ${SCROLL_FADE}`}>
          {USAGE_BREAKDOWNS.map((b) => (
            <Chip key={b} active={breakdown === b} onClick={() => onBreakdown(b)}>
              {BREAKDOWN_LABEL[b]}
            </Chip>
          ))}
        </div>
      )}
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
                <th className={`${TH} w-[64px] text-right max-md:w-[48px] max-md:px-1.5`}>Runs</th>
                {simple ? null : <th className={`${TH} w-[84px] text-right max-md:hidden`}>Succeeded</th>}
                {simple ? null : <th className={`${TH} w-[84px] text-right max-md:hidden`}>Tokens</th>}
                <th className={`${TH} w-[84px] text-right max-md:w-[68px] max-md:px-1.5`}>Cost</th>
                {simple ? null : (
                  <th className={`${TH} w-[72px] text-right max-md:w-[64px] max-md:px-1.5`} title={`Cost vs ${vs}`}>
                    Change
                  </th>
                )}
                {simple ? null : <th className={`${TH} w-[92px] text-right max-md:hidden`}>Avg time</th>}
              </tr>
            </thead>
            <tbody>
              {top.map((g) => {
                const n = name(g);
                return (
                  <tr key={JSON.stringify(g.key)} className="border-b border-bd last:border-b-0">
                    <td className={`${TD} min-w-0`}>
                      {/* Phones have no hover title (VM-2063): the name wraps under its key. */}
                      <div
                        className="flex min-w-0 items-center gap-1.5 max-md:flex-wrap max-md:gap-x-1.5 max-md:gap-y-0"
                        title={n.key ? `${n.key} ${n.text}` : n.text}
                      >
                        {n.color !== undefined ? <AccountDot color={n.color} /> : null}
                        {n.key ? <span className="shrink-0 font-mono text-[12px] text-tx2">{n.key}</span> : null}
                        {n.href ? (
                          <Link
                            to={n.href}
                            className={`min-w-0 hover:underline ${NAME} ${n.mono ? 'font-mono text-[12px]' : ''}`}
                          >
                            {n.text}
                          </Link>
                        ) : (
                          <span className={`min-w-0 ${NAME} ${n.mono ? 'font-mono text-[12px]' : ''}`}>{n.text}</span>
                        )}
                      </div>
                      {n.sub ? <div className="truncate text-[12px] text-tx3">{n.sub}</div> : null}
                    </td>
                    <td className={`${TD} ${NUM} max-md:px-1.5`}>{g.runs}</td>
                    {simple ? null : <td className={`${TD} ${NUM} max-md:hidden`}>{successRate(g)}</td>}
                    {simple ? null : <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(totalTokens(g))}</td>}
                    <td className={`${TD} ${NUM} max-md:px-1.5`}>{usd(g.cost_usd)}</td>
                    {simple ? null : (
                      <td className={`${TD} ${NUM} max-md:px-1.5`}>
                        <Delta
                          cur={g.cost_usd}
                          prev={prevCost ? (prevCost.get(JSON.stringify(g.key)) ?? 0) : null}
                          format={usd}
                          good="down"
                          vs={vs}
                        />
                      </td>
                    )}
                    {simple ? null : (
                      <td className={`${TD} ${NUM} max-md:hidden`}>
                        {shortDuration(g.timed ? g.duration_ms / g.timed : null)}
                      </td>
                    )}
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

/** The buckets the chart's axis labels: start, middle and end (DESIGN §5), each once — two or one bucket early in a
 * day would repeat the end (VM-1242). */
export function axisBuckets<T>(buckets: readonly T[]): T[] {
  if (buckets.length <= 2) return [...buckets];
  return [buckets[0]!, buckets[Math.floor(buckets.length / 2)]!, buckets.at(-1)!];
}

/** The most expensive runs of the range (of its newest 200). */
function TopRuns({ win, slug, project }: { win: UsageWindow; slug: string; project: string | null }) {
  const runs = useRecentRuns(win, project);
  const projectMap = useProjectMap();
  const top = [...(runs.data ?? [])]
    .filter((r) => r.usage.cost_usd > 0 || totalTokens(r.usage) > 0)
    .sort((a, b) => b.usage.cost_usd - a.usage.cost_usd || totalTokens(b.usage) - totalTokens(a.usage))
    .slice(0, 10);
  return (
    <Card>
      <CardHeader
        title="Most expensive runs"
        right={
          <>
            {runs.data && runs.data.length >= 200 ? <span className="text-tx3">of the newest 200</span> : null}
            <CsvButton
              what="the most expensive runs"
              name={csvName('usage', 'most-expensive-runs', slug)}
              rows={
                runs.data
                  ? () => [
                      ['run_id', 'project', 'mode', 'model', 'status', 'duration_s', 'tokens', 'cost_usd'],
                      ...top.map((r) => {
                        const p = projectMap.get(r.project_id);
                        const d = runDuration(r);
                        return [
                          r.id,
                          p ? (p.internal ? 'Controller' : p.name) : r.project_id,
                          r.mode,
                          r.model,
                          r.status,
                          d === null ? null : Math.round(d / 1000),
                          totalTokens(r.usage),
                          round6(r.usage.cost_usd),
                        ];
                      }),
                    ]
                  : null
              }
            />
          </>
        }
      />
      {/* Says how it differs from Where the money goes › Top runs by cost in the range (SPEC §usage, VM-1242). */}
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
        <span className="block max-w-[72ch]">
          Runs of the range by their whole cost, also what they spent outside it. Where the money goes counts only the
          cost inside the range.
        </span>
      </p>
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
                  <span className="truncate">{p ? (p.internal ? 'Controller' : p.name) : r.project_id.slice(-6)}</span>
                  <span className="truncate font-mono text-[12px] text-tx3 max-md:hidden">{r.model}</span>
                </span>
                {/* Fixed columns, so durations, tokens, costs and statuses line up row to row (VM-433). */}
                <span className="flex shrink-0 items-center gap-3 font-mono text-[12px] tabular-nums">
                  <span className="w-[56px] text-right text-tx3 max-md:hidden">{shortDuration(runDuration(r))}</span>
                  <span className="w-[52px] text-right text-tx2">{tokens(totalTokens(r.usage))}</span>
                  <span className="w-[64px] text-right">{usd(r.usage.cost_usd)}</span>
                  <span className="w-[84px] max-md:hidden">
                    <RunStatusPill status={r.status} />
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
