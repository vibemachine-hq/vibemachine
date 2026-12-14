/**
 * Usage insights (SPEC §17.8.1, task VM-1007): the period's per-run usage grouped by what the runs belong to, and
 * efficiency figures with fixed definitions (wasted spend, cost per finished task, cache savings, throughput).
 */
import { estimateCostUsd } from '@vibem/agent-adapters';
import {
  INTERACTIVE_MODES,
  runEndGroup,
  TASK_TYPES,
  type TaskType,
  type UsageBreakdown,
  type UsageBreakdownQuery,
  type UsageEfficiency,
  type UsageEfficiencyQuery,
  type UsageGroup,
  WASTE_REASONS,
  type WasteReason,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { RunUsageJoined, TaskRun, TaskTransition } from '../db/repositories/usage-insights.js';
import { HttpError } from '../errors.js';

type Counters = UsageBreakdown['totals'];
type GroupContext = NonNullable<UsageBreakdown['groups'][number]['context']>;
const KEYS = [
  'input',
  'output',
  'cache_read',
  'cache_write',
  'reasoning',
  'requests',
  'cost_usd',
  'unpriced',
] as const satisfies readonly (keyof Counters)[];
const zero = (): Counters => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  requests: 0,
  cost_usd: 0,
  unpriced: 0,
});
const usd = (v: number) => Math.round(v * 1e6) / 1e6;
const SESSIONS = new Set<string>(INTERACTIVE_MODES);
/** Run statuses whose spend produced nothing kept. */
const FAILED = new Set(['failed', 'stopped', 'lost']);
/** Statuses of a work run that ended (VM-1681: run ends). */
const RUN_ENDED = new Set<string>(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);
/** A task sent back from review (or an owner approval) to these statuses may count as returned. */
const RETURNED_TO = new Set(['ready', 'in_progress', 'backlog', 'blocked']);
const RETURNED_FROM = new Set(['review', 'verified']);
/** Event actions that return a task: a rejection or a reopen (VM-1743). */
const RETURN_ACTIONS = new Set(['reject', 'reopen']);

/**
 * A return (VM-1743): out of review back to work, by a rejection (an attempt more, or the `reject` event) or a reopen —
 * not a release of a run that ended before its branch merged (that run is failed or lost already) or a subtask rule.
 */
export function isReturn(t: TaskTransition): boolean {
  if (t.from === null || !RETURNED_FROM.has(t.from) || !RETURNED_TO.has(t.to)) return false;
  if (t.action) return RETURN_ACTIONS.has(t.action);
  return typeof t.attempts === 'number' && typeof t.prev_attempts === 'number' && t.attempts > t.prev_attempts;
}

function add(into: Counters, r: Counters, f = 1): void {
  for (const k of KEYS) into[k] += r[k] * f;
}
function finish(c: Counters): Counters {
  // Splitting a run among its tasks makes fractions: counts stay integers.
  const out = { ...c };
  for (const k of KEYS) out[k] = k === 'cost_usd' ? usd(c[k]) : Math.round(c[k]);
  return out;
}
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function stats(xs: number[]) {
  const total = xs.reduce((a, b) => a + b, 0);
  return {
    count: xs.length,
    total_usd: usd(total),
    mean_usd: usd(xs.length ? total / xs.length : 0),
    median_usd: usd(median(xs)),
  };
}

export interface UsageInsightsOptions {
  repos: Pick<Repositories, 'projects' | 'usageInsights'>;
  /** The period of a query (`UsageService.period`). */
  period: (q: { since?: string | undefined; until?: string | undefined }) => { since: string; until: string };
}

export class UsageInsights {
  constructor(private readonly opts: UsageInsightsOptions) {}

  private project(ref: string | undefined): string | undefined {
    if (!ref) return undefined;
    const id = this.opts.repos.projects.resolve(ref)?.id;
    if (!id) throw HttpError.notFound('project not found');
    return id;
  }

  /** `GET /usage/breakdown`. */
  breakdown(q: UsageBreakdownQuery): UsageBreakdown {
    const { since, until } = this.opts.period(q);
    const groupBy: UsageGroup = q.group_by ?? 'project';
    const kind = q.kind ?? 'all';
    const limit = Number(q.limit ?? 50);
    const rows = this.opts.repos.usageInsights.runUsage(since, until, this.project(q.project));
    const runOf = new Map<string, RunUsageJoined>();
    const work = zero();
    const sessions = zero();
    const groups = new Map<string | null, { c: Counters; runs: Set<string> }>();
    const into = (key: string | null, r: RunUsageJoined, f: number) => {
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { c: zero(), runs: new Set() }));
      add(g.c, r, f);
      g.runs.add(r.run_id);
    };
    for (const r of rows) {
      const session = r.mode !== null && SESSIONS.has(r.mode);
      add(session ? sessions : work, r);
      if (!runOf.has(r.run_id)) runOf.set(r.run_id, r);
      if ((kind === 'work' && session) || (kind === 'sessions' && !session)) continue;
      if (groupBy === 'task') {
        if (r.task_ids.length === 0) into(null, r, 1);
        for (const t of r.task_ids) into(t, r, 1 / r.task_ids.length);
      } else into(this.keyOf(groupBy, r), r, 1);
    }
    if (groupBy === 'milestone') this.regroupByMilestone(groups);
    const totals = zero();
    for (const g of groups.values()) add(totals, g.c);
    const labels = this.labels(
      groupBy,
      [...groups.keys()].filter((k): k is string => k !== null),
    );
    const sorted = [...groups.entries()].sort(
      (a, b) => b[1].c.cost_usd - a[1].c.cost_usd || b[1].c.input - a[1].c.input,
    );
    const shown = sorted.slice(0, limit);
    const contexts = this.contexts(
      groupBy,
      shown.map(([k]) => k).filter((k): k is string => k !== null),
      runOf,
    );
    const left = sorted.slice(limit);
    let rest: UsageBreakdown['rest'] = null;
    if (left.length) {
      const c = zero();
      for (const [, g] of left) add(c, g.c);
      rest = { ...finish(c), groups: left.length };
    }
    return {
      since,
      until,
      group_by: groupBy,
      kind,
      groups: shown.map(([key, g]) => ({
        key,
        label: key === null ? '(none)' : (labels.get(key) ?? key),
        runs: g.runs.size,
        ...finish(g.c),
        share: totals.cost_usd > 0 ? Math.round((g.c.cost_usd / totals.cost_usd) * 1e4) / 1e4 : 0,
        ...(key !== null && contexts.has(key) ? { context: contexts.get(key)! } : {}),
      })),
      rest,
      totals: finish(totals),
      work: finish(work),
      sessions: finish(sessions),
    };
  }

  /** Links of the shown task, run, lane and milestone groups (task VM-1009). */
  private contexts(g: UsageGroup, keys: string[], runOf: Map<string, RunUsageJoined>): Map<string, GroupContext> {
    const ins = this.opts.repos.usageInsights;
    const out = new Map<string, GroupContext>();
    if (keys.length === 0) return out;
    if (g === 'lane' || g === 'milestone') {
      for (const [id, project_id] of ins.projectsOf(g === 'lane' ? 'lanes' : 'milestones', keys))
        out.set(id, { project_id });
    } else if (g === 'task') {
      for (const [id, t] of ins.tasks(keys)) out.set(id, { project_id: t.project_id, title: t.title });
    } else if (g === 'run') {
      const runs = keys.map((k) => runOf.get(k)).filter((r): r is RunUsageJoined => !!r && r.project_id !== null);
      const firsts = runs.map((r) => r.task_ids[0]).filter((t): t is string => !!t);
      const tasks = ins.tasks([...new Set(firsts)]);
      const lanes = ins.labels('lanes', [...new Set(runs.map((r) => r.lane_id).filter((l): l is string => !!l))]);
      const accounts = ins.labels('accounts', [
        ...new Set(runs.map((r) => r.account_id).filter((a): a is string => !!a)),
      ]);
      for (const r of runs) {
        const first = r.task_ids[0];
        const task = first ? tasks.get(first) : undefined;
        const lane = r.lane_id ? lanes.get(r.lane_id) : undefined;
        const account = r.account_id ? accounts.get(r.account_id) : undefined;
        out.set(r.run_id, {
          project_id: r.project_id,
          ...(r.mode ? { mode: r.mode } : {}),
          ...(r.status ? { status: r.status } : {}),
          task: first && task ? { id: first, key: task.key } : null,
          tasks: r.task_ids.length,
          lane: r.lane_id && lane ? { id: r.lane_id, key: lane } : null,
          account: r.account_id && account ? { id: r.account_id, name: account } : null,
        });
      }
    }
    return out;
  }

  private keyOf(g: Exclude<UsageGroup, 'task'>, r: RunUsageJoined): string | null {
    switch (g) {
      case 'project':
        return r.project_id;
      case 'mode':
        return r.mode;
      case 'lane':
        return r.lane_id;
      case 'account':
        return r.account_id;
      case 'model':
        return r.model;
      case 'run':
        return r.run_id;
      case 'milestone':
        // Regrouped per task's milestone afterwards: a run's tasks may sit in different milestones.
        return JSON.stringify(r.task_ids);
    }
  }

  /** Task-list keys → milestone ids, a run's share split equally among its tasks. */
  private regroupByMilestone(groups: Map<string | null, { c: Counters; runs: Set<string> }>): void {
    const lists = [...groups.entries()].map(([k, g]) => ({ ids: JSON.parse(k ?? '[]') as string[], g }));
    const tasks = this.opts.repos.usageInsights.tasks([...new Set(lists.flatMap((l) => l.ids))]);
    groups.clear();
    for (const { ids, g } of lists) {
      const keys = ids.length ? ids.map((id) => tasks.get(id)?.milestone_id ?? null) : [null];
      for (const key of keys) {
        let m = groups.get(key);
        if (!m) groups.set(key, (m = { c: zero(), runs: new Set() }));
        add(m.c, g.c, 1 / keys.length);
        for (const r of g.runs) m.runs.add(r);
      }
    }
  }

  private labels(g: UsageGroup, ids: string[]): Map<string, string> {
    const ins = this.opts.repos.usageInsights;
    switch (g) {
      case 'project':
        return ins.labels('projects', ids);
      case 'lane':
        return ins.labels('lanes', ids);
      case 'milestone':
        return ins.labels('milestones', ids);
      case 'account':
        return ins.labels('accounts', ids);
      case 'task':
        return new Map([...ins.tasks(ids)].map(([id, t]) => [id, t.key]));
      default:
        return new Map();
    }
  }

  /** `GET /usage/efficiency`. */
  efficiency(q: UsageEfficiencyQuery): UsageEfficiency {
    const { since, until } = this.opts.period(q);
    const projectId = this.project(q.project);
    const ins = this.opts.repos.usageInsights;
    const rows = ins.runUsage(since, until, projectId);

    // Period cost per run (all models), work vs sessions.
    const runs = new Map<string, { cost: number; r: RunUsageJoined }>();
    let workUsd = 0;
    let sessionsUsd = 0;
    for (const r of rows) {
      if (r.mode !== null && SESSIONS.has(r.mode)) sessionsUsd += r.cost_usd;
      else workUsd += r.cost_usd;
      const e = runs.get(r.run_id);
      if (e) e.cost += r.cost_usd;
      else runs.set(r.run_id, { cost: r.cost_usd, r });
    }

    // Wasted: failed/stopped/lost runs, and the last dev run on a task before it was returned from review.
    const failed = { runs: 0, cost_usd: 0 };
    const returned = { runs: 0, cost_usd: 0 };
    const reasons = new Map<WasteReason, { runs: number; cost_usd: number }>(
      WASTE_REASONS.map((w) => [w, { runs: 0, cost_usd: 0 }]),
    );
    const wastedRuns: { r: RunUsageJoined; cost: number; reason: WasteReason }[] = [];
    const devTasks = new Set<string>();
    for (const { cost, r } of runs.values()) {
      if (r.mode === null || SESSIONS.has(r.mode)) continue;
      if (r.status !== null && FAILED.has(r.status)) {
        failed.runs++;
        failed.cost_usd += cost;
        const reason = r.status as WasteReason;
        reasons.get(reason)!.runs++;
        reasons.get(reason)!.cost_usd += cost;
        wastedRuns.push({ r, cost, reason });
      } else if (r.mode === 'dev') for (const t of r.task_ids) devTasks.add(t);
    }
    // A returned task costs its share of the run (VM-1743): the run's cost split equally among the tasks it took.
    for (const [id, { share, tasks }] of this.returnedRuns([...devTasks])) {
      const e = runs.get(id);
      if (!e || (e.r.status !== null && FAILED.has(e.r.status))) continue;
      const cost = e.cost * share;
      returned.runs++;
      returned.cost_usd += cost;
      reasons.get('returned')!.runs++;
      reasons.get('returned')!.cost_usd += cost;
      wastedRuns.push({ r: { ...e.r, task_ids: tasks }, cost, reason: 'returned' });
    }
    // How the ended work runs ended (VM-1681): status × end reason group, "context limit" its own row.
    const ends = new Map<string, UsageEfficiency['ends'][number]>();
    for (const { cost, r } of runs.values()) {
      if (r.mode === null || SESSIONS.has(r.mode) || r.status === null || !RUN_ENDED.has(r.status)) continue;
      const reason = runEndGroup(r.reason);
      const key = `${r.status} ${reason}`;
      const e = ends.get(key) ?? { status: r.status, reason, runs: 0, cost_usd: 0 };
      e.runs++;
      e.cost_usd += cost;
      ends.set(key, e);
    }
    const wastedUsd = failed.cost_usd + returned.cost_usd;
    const topWasted = wastedRuns.sort((a, b) => b.cost - a.cost).slice(0, 20);
    const wastedTasks = ins.tasks([...new Set(topWasted.map((w) => w.r.task_ids[0]).filter((t): t is string => !!t))]);

    // Cost per finished task: tasks that reached done in the period, every run on them all time.
    const doneInPeriod = ins.taskTransitions({ since, until, ...(projectId ? { projectId } : {}) });
    const finished = [...new Set(doneInPeriod.filter((t) => t.to === 'done').map((t) => t.task_id))];
    const taskRuns = ins.taskRuns(finished).filter((tr) => !SESSIONS.has(tr.mode));
    const costs = ins.runCosts([...new Set(taskRuns.map((tr) => tr.run_id))]);
    const perTask = new Map<string, number>(finished.map((id) => [id, 0]));
    for (const tr of taskRuns) {
      perTask.set(tr.task_id, (perTask.get(tr.task_id) ?? 0) + (costs.get(tr.run_id) ?? 0) / Math.max(1, tr.tasks));
    }
    // The day each finished task reached done (its last done in the period).
    const doneDay = new Map<string, string>();
    for (const t of doneInPeriod) if (t.to === 'done') doneDay.set(t.task_id, t.at.slice(0, 10));
    const types = ins.tasks(finished);
    const byType = new Map<TaskType, number[]>();
    for (const [id, cost] of perTask) {
      const type = types.get(id)?.type;
      if (!type) continue;
      byType.set(type, [...(byType.get(type) ?? []), cost]);
    }

    // Cache savings per model: cache reads priced as input minus their cache price.
    const cacheBy = new Map<string, { cache_read: number; savings: number; priced: boolean }>();
    let freshInput = 0;
    let cacheWrite = 0;
    let cacheRead = 0;
    for (const r of rows) {
      freshInput += r.input;
      cacheWrite += r.cache_write;
      cacheRead += r.cache_read;
      if (r.cache_read <= 0) continue;
      const asInput = estimateCostUsd(r.model, { input: r.cache_read, output: 0, cache_read: 0, cache_write: 0 });
      const asCache = estimateCostUsd(r.model, { input: 0, output: 0, cache_read: r.cache_read, cache_write: 0 });
      const priced = asInput !== undefined && asCache !== undefined;
      const e = cacheBy.get(r.model) ?? { cache_read: 0, savings: 0, priced };
      e.cache_read += r.cache_read;
      if (priced) e.savings += asInput - asCache;
      cacheBy.set(r.model, e);
    }

    // Throughput per UTC day.
    const days = new Map<string, { done: number; verified: number; merged: number }>();
    for (let t = Date.parse(since.slice(0, 10)); t < Date.parse(until); t += 86_400_000) {
      days.set(new Date(t).toISOString().slice(0, 10), { done: 0, verified: 0, merged: 0 });
    }
    for (const t of doneInPeriod) {
      const d = days.get(t.at.slice(0, 10));
      if (d && t.to === 'done') d.done++;
      if (d && t.to === 'verified') d.verified++;
    }
    for (const [day, n] of ins.mergesPerDay(since, until, projectId)) {
      const d = days.get(day);
      if (d) d.merged += n;
    }
    const workPerDay = ins.workCostPerDay(since, until, projectId);
    const finishedPerDay = new Map<string, number[]>();
    for (const [id, cost] of perTask) {
      const day = doneDay.get(id);
      if (day) finishedPerDay.set(day, [...(finishedPerDay.get(day) ?? []), cost]);
    }

    return {
      since,
      until,
      cost: { work_usd: usd(workUsd), sessions_usd: usd(sessionsUsd) },
      wasted: {
        cost_usd: usd(wastedUsd),
        share: workUsd > 0 ? Math.round((wastedUsd / workUsd) * 1e4) / 1e4 : 0,
        failed: { runs: failed.runs, cost_usd: usd(failed.cost_usd) },
        returned: { runs: returned.runs, cost_usd: usd(returned.cost_usd) },
        reasons: [...reasons.entries()].map(([reason, w]) => ({ reason, runs: w.runs, cost_usd: usd(w.cost_usd) })),
        runs: topWasted.map(({ r, cost, reason }) => {
          const first = r.task_ids[0];
          const task = first ? wastedTasks.get(first) : undefined;
          return {
            run_id: r.run_id,
            project_id: r.project_id,
            mode: r.mode,
            status: r.status,
            reason,
            cost_usd: usd(cost),
            task: first && task ? { id: first, key: task.key } : null,
          };
        }),
      },
      ends: [...ends.values()]
        .sort((a, b) => b.runs - a.runs || a.status.localeCompare(b.status) || a.reason.localeCompare(b.reason))
        .map((e) => ({ ...e, cost_usd: usd(e.cost_usd) })),
      finished_tasks: {
        ...stats([...perTask.values()]),
        by_type: TASK_TYPES.filter((t) => byType.has(t)).map((type) => ({ type, ...stats(byType.get(type)!) })),
      },
      cache: {
        cache_read: [...cacheBy.values()].reduce((a, e) => a + e.cache_read, 0),
        input: freshInput,
        cache_write: cacheWrite,
        share:
          freshInput + cacheWrite + cacheRead > 0
            ? Math.round((cacheRead / (freshInput + cacheWrite + cacheRead)) * 1e4) / 1e4
            : 0,
        savings_usd: usd([...cacheBy.values()].reduce((a, e) => a + e.savings, 0)),
        by_model: [...cacheBy.entries()]
          .filter(([, e]) => e.priced)
          .sort((a, b) => b[1].savings - a[1].savings)
          .map(([model, e]) => ({ model, cache_read: e.cache_read, savings_usd: usd(e.savings) })),
        unpriced_models: [...cacheBy.entries()].filter(([, e]) => !e.priced).map(([m]) => m),
      },
      throughput: [...days.entries()].map(([day, d]) => {
        const done = stats(finishedPerDay.get(day) ?? []);
        return {
          day,
          ...d,
          work_usd: usd(workPerDay.get(day) ?? 0),
          done_median_usd: done.median_usd,
          done_mean_usd: done.mean_usd,
        };
      }),
    };
  }

  /**
   * Dev runs whose task was returned (VM-1743: rejected or reopened from review, {@link isReturn}): for each return the
   * last dev run on the task created before it, with the share of that run's cost the returned tasks carry (returned
   * tasks / tasks the run took) and the returned tasks.
   */
  private returnedRuns(taskIds: string[]): Map<string, { share: number; tasks: string[] }> {
    const ins = this.opts.repos.usageInsights;
    const out = new Map<string, { share: number; tasks: string[] }>();
    const returns = ins.taskTransitions({ taskIds }).filter(isReturn);
    if (returns.length === 0) return out;
    const byTask = new Map<string, TaskRun[]>();
    for (const tr of ins.taskRuns([...new Set(returns.map((r) => r.task_id))])) {
      if (tr.mode !== 'dev') continue;
      byTask.set(tr.task_id, [...(byTask.get(tr.task_id) ?? []), tr]);
    }
    const counted = new Set<string>();
    for (const ret of returns) {
      const before = (byTask.get(ret.task_id) ?? []).filter((r) => r.created_at < ret.at);
      const last = before.sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1);
      // The same run's task returned twice counts once.
      if (!last || counted.has(`${last.run_id} ${ret.task_id}`)) continue;
      counted.add(`${last.run_id} ${ret.task_id}`);
      const e = out.get(last.run_id) ?? { share: 0, tasks: [] };
      e.share += 1 / Math.max(1, last.tasks);
      e.tasks.push(ret.task_id);
      out.set(last.run_id, e);
    }
    return out;
  }
}
