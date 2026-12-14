/**
 * Task cost (VM-1748, SPEC §17.8): each task's share of every work run that took it (a run's all-time cost split
 * equally among its tasks, the split of `GET /usage/efficiency`'s cost per finished task, VM-1743), the project's
 * median cost of done tasks per size, and the outlier rule: a task costing more than `budget.task_cost_outlier` ×
 * the median of its size is marked and gets one owner notice (checked after every work run ends).
 */
import {
  INTERACTIVE_MODES,
  NOTICE_TTL_DAYS,
  resolveConfig,
  TASK_SIZES,
  type ConfigOverrides,
  type EventEnvelope,
  type JsonObject,
  type Project,
  type Run,
  type TaskCosts,
  type TaskSize,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TaskCostRow } from '../db/repositories/usage-insights.js';
import type { EventBus } from '../events/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { usd as money } from './budget.js';

/** Done tasks with a cost a size needs before its median counts. */
export const TASK_COST_MIN_SAMPLES = 5;
/** Dedup key of a task's cost notice: one per task, ever. */
export const taskCostNoticeKey = (taskId: string) => `task-cost:${taskId}`;

const SESSIONS = new Set<string>(INTERACTIVE_MODES);
const usd = (v: number) => Math.round(v * 1e6) / 1e6;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median cost of done tasks with a cost, per size; null below {@link TASK_COST_MIN_SAMPLES}. */
export function sizeMedians(rows: readonly Pick<TaskCostRow, 'size' | 'status' | 'cost_usd'>[]) {
  const out = {} as Record<TaskSize, number | null>;
  for (const size of TASK_SIZES) {
    const xs = rows.filter((r) => r.size === size && r.status === 'done' && r.cost_usd > 0).map((r) => r.cost_usd);
    out[size] = xs.length >= TASK_COST_MIN_SAMPLES ? usd(median(xs)) : null;
  }
  return out;
}

/** The task passes `factor` × the median of its size. */
export function isOutlier(cost: number, med: number | null, factor: number | null): boolean {
  return factor !== null && med !== null && med > 0 && cost > factor * med;
}

export interface TaskCostServiceOptions {
  repos: Pick<Repositories, 'usageInsights' | 'projects' | 'config' | 'inbox'>;
  events?: EventBus;
  transaction?: <T>(fn: () => T) => T;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class TaskCostService {
  constructor(private readonly opts: TaskCostServiceOptions) {}

  private factor(project: Project): number | null {
    const global = (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides;
    return resolveConfig({ global, project: project.config_overrides as ConfigOverrides }).config.budget
      .task_cost_outlier;
  }

  /** `GET /projects/:id/task-costs`. */
  costs(project: Project): TaskCosts {
    const rows = this.opts.repos.usageInsights.taskCosts(project.id);
    const factor = this.factor(project);
    const medians = sizeMedians(rows);
    return {
      factor,
      median_usd: medians,
      items: rows
        .map((r) => ({
          task_id: r.task_id,
          key: r.key,
          size: r.size,
          cost_usd: usd(r.cost_usd),
          runs: r.runs,
          attempts: r.attempts,
          outlier: isOutlier(r.cost_usd, medians[r.size], factor),
        }))
        .sort((a, b) => b.cost_usd - a.cost_usd || a.key.localeCompare(b.key)),
    };
  }

  /** Bus listener: a work run that ended checks its tasks. */
  onEvent(event: EventEnvelope): void {
    if (event.type !== 'run.ended') return;
    const run = (event.data as { run?: Run | null } | undefined)?.run;
    if (!run || SESSIONS.has(run.mode) || run.task_ids.length === 0) return;
    try {
      this.check(run);
    } catch (err) {
      this.opts.log?.('task cost check failed', { run_id: run.id, err: String(err) });
    }
  }

  /** One notice for each of the run's tasks that costs an outlier and never had one. */
  check(run: Pick<Run, 'id' | 'project_id' | 'task_ids'>): void {
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) return;
    const costs = this.costs(project);
    if (costs.factor === null) return;
    const mine = new Set(run.task_ids);
    for (const t of costs.items) {
      if (!t.outlier || !mine.has(t.task_id)) continue;
      const key = taskCostNoticeKey(t.task_id);
      if (this.opts.repos.inbox.byDedupKey(key)) continue;
      const med = costs.median_usd[t.size]!;
      const times = Math.round((t.cost_usd / med) * 10) / 10;
      const title = `${t.key} cost ${money(t.cost_usd)}, ${times}× the median of size ${t.size} tasks`;
      const context =
        `Task ${t.key} has cost ${money(t.cost_usd)} over ${t.runs} work run${t.runs === 1 ? '' : 's'} ` +
        `(attempts: ${t.attempts}); finished size ${t.size} tasks of this project cost ${money(med)} (median). ` +
        `The alert is \`budget.task_cost_outlier\` (${costs.factor}× the median); you get one notice per task.`;
      this.notify(project.id, t.task_id, run.id, key, title, context);
    }
  }

  private notify(projectId: string, taskId: string, runId: string, key: string, title: string, context: string) {
    const now = (this.opts.now ?? Date.now)();
    const work = () => {
      const item = this.opts.repos.inbox.create({
        project_id: projectId,
        type: 'notice',
        urgency: 'low',
        blocking: false,
        title: title.slice(0, 200),
        context,
        options: [{ key: NOTICE_OK, label: 'OK' }],
        default_option: NOTICE_OK,
        task_ids: [taskId],
        run_id: runId,
        dedup_key: key,
        auto_resolve_at: new Date(now + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
        created_by: 'system',
      });
      this.opts.events?.publish({
        type: 'inbox.created',
        project_id: projectId,
        actor: 'system',
        summary: item.title,
        run_id: runId,
        task_id: taskId,
        data: item as unknown as JsonObject,
      });
    };
    const tx = this.opts.transaction;
    const atomic = () => (tx ? tx(work) : work());
    if (this.opts.events) this.opts.events.atomic(atomic);
    else atomic();
  }
}
