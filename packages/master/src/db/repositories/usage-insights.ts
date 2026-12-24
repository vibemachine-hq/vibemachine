/**
 * Read side of the usage insights (task VM-1007, SPEC §17.8.1): per-run usage joined with what a run belongs to, task
 * status transitions from the entity history and merges from the audit log. Aggregation happens in
 * `usage/insights.ts`.
 */
import {
  INTERACTIVE_MODES,
  type RunMode,
  type RunStatus,
  type TaskSize,
  type TaskStatus,
  type TaskType,
} from '@vibem/shared';
import { sql } from 'drizzle-orm';
import type { RepoContext } from './context.js';
import { hourOf } from './usage.js';

/** One run × model in a period, with the run's attributes (null: the run was deleted). */
export interface RunUsageJoined {
  run_id: string;
  model: string;
  project_id: string | null;
  mode: RunMode | null;
  status: RunStatus | null;
  /** The run's end reason (VM-1681: run ends grouped by it). */
  reason: string | null;
  lane_id: string | null;
  account_id: string | null;
  task_ids: string[];
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  requests: number;
  cost_usd: number;
  unpriced: number;
}

/** What the usage insights need of a task. */
export interface UsageTaskInfo {
  key: string;
  type: TaskType;
  milestone_id: string | null;
  project_id: string;
  title: string;
}

/** A task status change from the entity history. */
export interface TaskTransition {
  task_id: string;
  project_id: string | null;
  from: string | null;
  to: string;
  at: string;
  /** The action of the linked `task.updated` event (`reject`, `reopen`, …; VM-1743), null without one. */
  action?: string | null;
  /** `attempts` before and after the change (VM-1743: a rejection counts one). */
  prev_attempts?: number | null;
  attempts?: number | null;
}

/** The runs that worked on a task: id, mode, task count, end. */
export interface TaskRun {
  task_id: string;
  run_id: string;
  mode: RunMode;
  tasks: number;
  ended_at: string | null;
  created_at: string;
}

/** A project's task with the cost of its work runs (VM-1748). */
export interface TaskCostRow {
  task_id: string;
  key: string;
  size: TaskSize;
  status: TaskStatus;
  attempts: number;
  /** Each work run's all-time cost split equally among the tasks it took, summed. */
  cost_usd: number;
  runs: number;
}

/** A run placed on a node (task VM-1011). */
export interface NodeRunRow {
  id: string;
  node_id: string;
  project_id: string;
  mode: RunMode;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  memory_mb: number | null;
  task_count: number;
  task_key: string | null;
}

/** Run statuses after which a run holds no resources; `idle` sessions are let go too. */
const ENDED: readonly RunStatus[] = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited', 'idle'];

const parseIds = (v: unknown): string[] => {
  if (typeof v !== 'string') return [];
  try {
    const a: unknown = JSON.parse(v);
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

export function usageInsightsRepository({ db }: RepoContext) {
  return {
    /**
     * Runs placed on a node that were active in `[since, until)` (started before `until`, not ended before `since`),
     * with their memory request and first task's key (task VM-1011, the Usage page's node section). A run that ended
     * without an end time counts until it started.
     */
    nodeRuns(since: string, until: string): NodeRunRow[] {
      return db.all<NodeRunRow>(sql`
        SELECT r.id, r.node_id, r.project_id, r.mode, r.status, r.started_at,
          CASE WHEN r.ended_at IS NULL AND r.status IN (${sql.join(
            ENDED.map((st) => sql`${st}`),
            sql`, `,
          )}) THEN r.started_at ELSE r.ended_at END AS ended_at,
          json_extract(r.resources, '$.requests.memory_mb') AS memory_mb,
          json_array_length(r.task_ids) AS task_count,
          (SELECT t.key FROM tasks t WHERE t.id = json_extract(r.task_ids, '$[0]')) AS task_key
        FROM runs r
        WHERE r.node_id IS NOT NULL AND r.started_at IS NOT NULL AND r.started_at < ${until}
          AND (r.ended_at IS NULL OR r.ended_at >= ${since})
        ORDER BY r.started_at DESC`);
    },

    /** Usage per run and model in the hours of `[since, until)`, joined with its run. */
    runUsage(since: string, until: string, projectId?: string): RunUsageJoined[] {
      const rows = db.all<Omit<RunUsageJoined, 'task_ids'> & { task_ids: string | null }>(sql`
        SELECT u.run_id, u.model, r.project_id, r.mode, r.status, r.reason, r.lane_id, r.account_id, r.task_ids,
          sum(u.input) AS input, sum(u.output) AS output, sum(u.cache_read) AS cache_read,
          sum(u.cache_write) AS cache_write, sum(u.reasoning) AS reasoning, sum(u.requests) AS requests,
          sum(u.cost_usd) AS cost_usd, sum(u.unpriced) AS unpriced
        FROM run_usage u LEFT JOIN runs r ON r.id = u.run_id
        WHERE u.hour >= ${hourOf(since)} AND u.hour < ${until}
          ${projectId ? sql`AND r.project_id = ${projectId}` : sql``}
        GROUP BY u.run_id, u.model`);
      return rows.map((r) => ({ ...r, task_ids: parseIds(r.task_ids) }));
    },

    /** All-time cost of each run. */
    runCosts(runIds: readonly string[]): Map<string, number> {
      const out = new Map<string, number>();
      for (let i = 0; i < runIds.length; i += 500) {
        const ids = runIds.slice(i, i + 500);
        const rows = db.all<{ run_id: string; cost: number }>(sql`
          SELECT run_id, sum(cost_usd) AS cost FROM run_usage
          WHERE run_id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )}) GROUP BY run_id`);
        for (const r of rows) out.set(r.run_id, r.cost);
      }
      return out;
    },

    /**
     * Status changes of tasks: every task version whose status differs from the version before it (a created task
     * has `from` null). The oldest version left after the retention clean-up is no change (VM-2468). `taskIds` narrows to those tasks; `since`/`until` to changes in `[since, until)`.
     */
    taskTransitions(q: {
      since?: string;
      until?: string;
      taskIds?: readonly string[];
      projectId?: string;
    }): TaskTransition[] {
      if (q.taskIds && q.taskIds.length === 0) return [];
      const conds = [sql`entity = 'task'`, sql`op != 'delete'`];
      if (q.projectId) conds.push(sql`project_id = ${q.projectId}`);
      if (q.taskIds)
        conds.push(
          sql`entity_id IN (${sql.join(
            q.taskIds.map((id) => sql`${id}`),
            sql`, `,
          )})`,
        );
      const outer = [sql`(prev != status OR (prev IS NULL AND op = 'create'))`];
      if (q.since) outer.push(sql`at >= ${q.since}`);
      if (q.until) outer.push(sql`at < ${q.until}`);
      return db.all<TaskTransition>(sql`
        SELECT task_id, project_id, prev AS "from", status AS "to", at, attempts, prev_attempts,
          (SELECT json_extract(e.data, '$.action') FROM events e WHERE e.seq = event_seq) AS action FROM (
          SELECT entity_id AS task_id, project_id, op, at, event_seq, json_extract(data, '$.status') AS status,
            lag(json_extract(data, '$.status')) OVER (PARTITION BY entity_id ORDER BY seq) AS prev,
            json_extract(data, '$.attempts') AS attempts,
            lag(json_extract(data, '$.attempts')) OVER (PARTITION BY entity_id ORDER BY seq) AS prev_attempts
          FROM entity_history WHERE ${sql.join(conds, sql` AND `)}
        ) WHERE ${sql.join(outer, sql` AND `)} ORDER BY at`);
    },

    /** The runs that worked on each of `taskIds` (from the runs' `task_ids`). */
    taskRuns(taskIds: readonly string[]): TaskRun[] {
      const out: TaskRun[] = [];
      for (let i = 0; i < taskIds.length; i += 500) {
        const ids = taskIds.slice(i, i + 500);
        out.push(
          ...db.all<TaskRun>(sql`
            SELECT j.value AS task_id, r.id AS run_id, r.mode, json_array_length(r.task_ids) AS tasks, r.ended_at,
              r.created_at
            FROM runs r, json_each(r.task_ids) j
            WHERE j.value IN (${sql.join(
              ids.map((id) => sql`${id}`),
              sql`, `,
            )})`),
        );
      }
      return out;
    },

    /**
     * The project's tasks that work runs (not controller/chat) took, with their share of those runs' all-time cost: a
     * run's cost split equally among its tasks (VM-1748; the split of the efficiency's cost per finished task).
     */
    taskCosts(projectId: string): TaskCostRow[] {
      const sessions = sql.join(
        INTERACTIVE_MODES.map((m) => sql`${m}`),
        sql`, `,
      );
      return db.all<TaskCostRow>(sql`
        WITH tr AS (
          SELECT j.value AS task_id, r.id AS run_id, max(1, json_array_length(r.task_ids)) AS n
          FROM runs r, json_each(r.task_ids) j
          WHERE r.mode NOT IN (${sessions})
            AND j.value IN (SELECT id FROM tasks WHERE project_id = ${projectId})
        ), c AS (
          SELECT run_id, sum(cost_usd) AS cost FROM run_usage
          WHERE run_id IN (SELECT run_id FROM tr) GROUP BY run_id
        )
        SELECT t.id AS task_id, t.key, t.size, t.status, t.attempts,
          coalesce(sum(c.cost / tr.n), 0) AS cost_usd, count(DISTINCT tr.run_id) AS runs
        FROM tr JOIN tasks t ON t.id = tr.task_id LEFT JOIN c ON c.run_id = tr.run_id
        GROUP BY t.id`);
    },

    /** Key, type, milestone, project and title of tasks. */
    tasks(taskIds: readonly string[]): Map<string, UsageTaskInfo> {
      const out = new Map<string, UsageTaskInfo>();
      for (let i = 0; i < taskIds.length; i += 500) {
        const ids = taskIds.slice(i, i + 500);
        const rows = db.all<UsageTaskInfo & { id: string }>(sql`
          SELECT id, key, type, milestone_id, project_id, title FROM tasks WHERE id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})`);
        for (const { id, ...t } of rows) out.set(id, t);
      }
      return out;
    },

    /** Project of lanes or milestones by id (task VM-1009: links of the usage breakdown). */
    projectsOf(kind: 'lanes' | 'milestones', ids: readonly string[]): Map<string, string> {
      const out = new Map<string, string>();
      for (let i = 0; i < ids.length; i += 500) {
        const rows = db.all<{ id: string; project_id: string }>(sql`
          SELECT id, project_id FROM ${sql.raw(kind)} WHERE id IN (${sql.join(
            ids.slice(i, i + 500).map((id) => sql`${id}`),
            sql`, `,
          )})`);
        for (const r of rows) out.set(r.id, r.project_id);
      }
      return out;
    },

    /** Names of lanes, milestones, projects and accounts by id. */
    labels(kind: 'lanes' | 'milestones' | 'projects' | 'accounts', ids: readonly string[]): Map<string, string> {
      const out = new Map<string, string>();
      if (ids.length === 0) return out;
      const col = { lanes: sql`key`, milestones: sql`key`, projects: sql`slug`, accounts: sql`name` }[kind];
      for (let i = 0; i < ids.length; i += 500) {
        const rows = db.all<{ id: string; label: string }>(sql`
          SELECT id, ${col} AS label FROM ${sql.raw(kind)} WHERE id IN (${sql.join(
            ids.slice(i, i + 500).map((id) => sql`${id}`),
            sql`, `,
          )})`);
        for (const r of rows) out.set(r.id, r.label);
      }
      return out;
    },

    /** Work cost (not controller/chat sessions) per UTC day of the hours in `[since, until)` (task VM-1010). */
    workCostPerDay(since: string, until: string, projectId?: string): Map<string, number> {
      const rows = db.all<{ day: string; cost: number }>(sql`
        SELECT substr(u.hour, 1, 10) AS day, sum(u.cost_usd) AS cost
        FROM run_usage u LEFT JOIN runs r ON r.id = u.run_id
        WHERE u.hour >= ${hourOf(since)} AND u.hour < ${until}
          AND (r.mode IS NULL OR r.mode NOT IN ('controller', 'chat'))
          ${projectId ? sql`AND r.project_id = ${projectId}` : sql``}
        GROUP BY day`);
      return new Map(rows.map((r) => [r.day, r.cost]));
    },

    /** Successful merges per UTC day in `[since, until)`: `run.merged` with result merged or fast_forward. */
    mergesPerDay(since: string, until: string, projectId?: string): Map<string, number> {
      const rows = db.all<{ day: string; n: number }>(sql`
        SELECT substr(ts, 1, 10) AS day, count(*) AS n FROM events
        WHERE type = 'run.merged' AND ts >= ${since} AND ts < ${until}
          AND json_extract(data, '$.result.status') IN ('merged', 'fast_forward')
          ${projectId ? sql`AND project_id = ${projectId}` : sql``}
        GROUP BY day`);
      return new Map(rows.map((r) => [r.day, r.n]));
    },
  };
}

export type UsageInsightsRepository = ReturnType<typeof usageInsightsRepository>;
