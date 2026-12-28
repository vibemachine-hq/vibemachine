/**
 * Read side of the work cycle measures (task VM-1600): ended runs, run-end merges and task moves of a project in a
 * window, read as light rows (`json_extract` on the event payloads, never the full task copy they carry). Aggregation
 * happens in `runs/cycle-stats.ts`.
 */
import type { RunMode, RunStatus, TaskMerge } from '@vibem/shared';
import { sql } from 'drizzle-orm';
import type { LimitedRunRow, LimitWaitRow } from '../../runs/limited-runs.js';
import type { RepoContext } from './context.js';

/** A run that ended in the window. */
export interface CycleRunRow {
  id: string;
  mode: RunMode;
  status: RunStatus;
  lane_id: string | null;
  test_role: 'gate' | 'tasks' | null;
  tasks: number;
  created_at: string;
  started_at: string | null;
  ended_at: string;
  context_tokens: number | null;
  context_window: number | null;
}

/** A run-end merge of a run branch (`run.merged` / `run.merge_conflict`) with the run it belongs to. */
export interface CycleMergeRow {
  ts: string;
  conflict: boolean;
  run_id: string;
  mode: RunMode;
  lane_id: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

/** An owner check answered in the window (VM-1662): failed or done, and where the run checked it first. */
export interface CycleOwnerCheckRow {
  failed: boolean;
  /** `verified_in` of its evidence section; null = none (made before VM-1662). */
  verified_in: string | null;
}

/** A pre-merge gate hold task (VM-1700) with its gate record: pending, or settled in the window. */
export interface CyclePreGateRow {
  state: 'pending' | 'passed' | 'failed' | 'approved' | 'declined';
  held_at: string;
  settled_at: string | null;
}

/** A per-task merge at review (`task.merged`, VM-1605) or its conflict (`task.merge_conflict`). */
export interface CyclePerTaskRow {
  ts: string;
  task_id: string;
  conflict: boolean;
  /** Repos merged (`task.merged`); 0 for a conflict. */
  repos: number;
  waited_ms: number | null;
}

/** A task with per-task merge records (VM-1610: footprint prediction quality), its text and merges. */
export interface CycleMergedTaskRow {
  id: string;
  title: string;
  description: string;
  acceptance: string[];
  paths: string[];
  parent_id: string | null;
  milestone_id: string | null;
  labels: string[];
  started_at: string | null;
  merged: Record<string, TaskMerge>;
}

/** A `task.updated` that moved a task into review, back to ready or verified it. */
export interface CycleTaskMoveRow {
  ts: string;
  task_id: string;
  action: string | null;
  from: string | null;
  to: string | null;
  run_status: string | null;
}

/** An ended work run for the model scorecard (VM-1659). */
export interface ScoredRunRow {
  id: string;
  mode: RunMode;
  model: string;
  effort: string;
  status: RunStatus;
  account_id: string | null;
  cost_usd: number | null;
}

/** A task move the scorecard judges by (VM-1659): a review, a verdict or a reopen, with the acting run. */
export interface VerdictEventRow {
  ts: string;
  task_id: string;
  run_id: string | null;
  action: 'review' | 'verify' | 'reject' | 'reopen';
}

export function cycleStatsRepository({ db }: RepoContext) {
  return {
    /** Ended work runs (no chats or controllers) of the project in `[since, until)` with their profile and cost. */
    scoredRuns(projectId: string, since: string, until: string): ScoredRunRow[] {
      return db.all<ScoredRunRow>(sql`
        SELECT id, mode, model, effort, status, account_id, json_extract(usage, '$.cost_usd') AS cost_usd
        FROM runs
        WHERE project_id = ${projectId} AND ended_at >= ${since} AND ended_at < ${until}
          AND mode IN ('dev', 'test', 'merge', 'research', 'design')`);
    },

    /** Reviews, verdicts and reopens of the project's tasks in `[since, until)`, oldest first. */
    verdictEvents(projectId: string, since: string, until: string): VerdictEventRow[] {
      return db.all<VerdictEventRow>(sql`
        SELECT ts, task_id, run_id, action FROM (
          SELECT seq, ts, task_id, run_id, json_extract(data, '$.action') AS action
          FROM events
          WHERE type = 'task.updated' AND project_id = ${projectId} AND ts >= ${since} AND ts < ${until}
            AND task_id IS NOT NULL
        )
        WHERE action IN ('review', 'verify', 'reject', 'reopen')
        ORDER BY seq`);
    },

    /**
     * Work runs (no chats or controllers) that ended in `[since, until)` with their account and status (VM-1811); of
     * one project, or of every project when `projectId` is null.
     */
    limitedRunRows(projectId: string | null, since: string, until: string): LimitedRunRow[] {
      return db.all<LimitedRunRow>(sql`
        SELECT account_id, status, ended_at FROM runs
        WHERE ended_at >= ${since} AND ended_at < ${until}
          AND mode IN ('dev', 'test', 'merge', 'research', 'design')
          ${projectId === null ? sql`` : sql`AND project_id = ${projectId}`}`);
    },

    /**
     * Limit waits of kept work sessions (VM-1677/1811): each `run.idle` of a work run that was not taken over, from
     * `from` to before `until`, with the account it waited on (the run's at that moment), its next `run.limit_resumed`
     * and the run's end. Of one project, or of every project when `projectId` is null.
     */
    limitWaitRows(projectId: string | null, from: string, until: string): LimitWaitRow[] {
      return db.all<LimitWaitRow>(sql`
        SELECT coalesce(json_extract(e.data, '$.run.account_id'), r.account_id) AS account_id, e.ts AS idle_at,
          (SELECT min(x.ts) FROM events x
            WHERE x.run_id = e.run_id AND x.type = 'run.limit_resumed' AND x.ts >= e.ts) AS resumed_at,
          r.ended_at
        FROM events e JOIN runs r ON r.id = e.run_id
        WHERE e.type = 'run.idle' AND e.ts >= ${from} AND e.ts < ${until}
          AND r.mode IN ('dev', 'test', 'merge', 'research', 'design') AND r.takeover = 0
          ${projectId === null ? sql`` : sql`AND e.project_id = ${projectId}`}`);
    },

    /** Runs of the project that ended in `[since, until)`. */
    endedRuns(projectId: string, since: string, until: string): CycleRunRow[] {
      return db.all<CycleRunRow>(sql`
        SELECT id, mode, status, lane_id, test_role, json_array_length(task_ids) AS tasks, created_at, started_at,
          ended_at, context_tokens, context_window
        FROM runs
        WHERE project_id = ${projectId} AND ended_at >= ${since} AND ended_at < ${until}`);
    },

    /**
     * Run-end merges in `[since, until)` attributed to a run that still exists. `branch_deleted` (the cleanup of a merge
     * task's branch another merge brought in) is not a merge of the run's own branch and is left out.
     */
    runMerges(projectId: string, since: string, until: string): CycleMergeRow[] {
      const rows = db.all<Omit<CycleMergeRow, 'conflict'> & { type: string }>(sql`
        SELECT e.ts, e.type, r.id AS run_id, r.mode, r.lane_id, r.created_at, r.started_at, r.ended_at
        FROM events e JOIN runs r ON r.id = e.run_id
        WHERE e.project_id = ${projectId} AND e.type IN ('run.merged', 'run.merge_conflict')
          AND e.ts >= ${since} AND e.ts < ${until}
          AND coalesce(json_extract(e.data, '$.result.status'), '') <> 'branch_deleted'`);
      return rows.map(({ type, ...r }) => ({ ...r, conflict: type === 'run.merge_conflict' }));
    },

    /** Per-task merges and their conflicts in `[since, until)` (workflow v2, VM-1605), oldest first. */
    perTaskMerges(projectId: string, since: string, until: string): CyclePerTaskRow[] {
      const rows = db.all<Omit<CyclePerTaskRow, 'conflict'> & { type: string }>(sql`
        SELECT ts, type, task_id,
          coalesce(json_array_length(data, '$.repos'), 0) AS repos,
          json_extract(data, '$.waited_ms') AS waited_ms
        FROM events
        WHERE project_id = ${projectId} AND type IN ('task.merged', 'task.merge_conflict')
          AND ts >= ${since} AND ts < ${until} AND task_id IS NOT NULL
        ORDER BY seq`);
      return rows.map(({ type, ...r }) => ({ ...r, conflict: type === 'task.merge_conflict' }));
    },

    /**
     * The project's tasks with per-task merge records (VM-1610), at most `limit` of the most recently updated: hot
     * files, learned footprints and the prediction quality of footprints read them.
     */
    mergedTasks(projectId: string, limit = 2000): CycleMergedTaskRow[] {
      const rows = db.all<Record<keyof CycleMergedTaskRow, string | null>>(sql`
        SELECT id, title, description, acceptance, paths, parent_id, milestone_id, labels, started_at, merged
        FROM tasks
        WHERE project_id = ${projectId} AND merged IS NOT NULL AND merged <> 'null' AND merged <> '{}'
        ORDER BY updated_at DESC LIMIT ${limit}`);
      const arr = (v: string | null) => (v ? (JSON.parse(v) as string[]) : []);
      return rows.map((r) => ({
        id: r.id!,
        title: r.title!,
        description: r.description ?? '',
        acceptance: arr(r.acceptance),
        paths: arr(r.paths),
        parent_id: r.parent_id,
        milestone_id: r.milestone_id,
        labels: arr(r.labels),
        started_at: r.started_at,
        merged: JSON.parse(r.merged!) as Record<string, TaskMerge>,
      }));
    },

    /** First start and done time of the tasks done in `[since, until)` that were started (VM-1607: cycle time). */
    doneTasks(projectId: string, since: string, until: string): { started_at: string; done_at: string }[] {
      return db.all<{ started_at: string; done_at: string }>(sql`
        SELECT started_at, done_at FROM tasks
        WHERE project_id = ${projectId} AND done_at >= ${since} AND done_at < ${until} AND started_at IS NOT NULL`);
    },

    /**
     * Owner checks answered `done` or `failed` in `[since, until)` (VM-1662) with the place their `## Evidence` section
     * names (`- Verified in: <place>`; null on items made before it).
     */
    ownerChecks(projectId: string, since: string, until: string): CycleOwnerCheckRow[] {
      const rows = db.all<{ option: string; context: string }>(sql`
        SELECT json_extract(answer, '$.option') AS option, context FROM inbox_items
        WHERE project_id = ${projectId} AND type = 'owner_task' AND answer IS NOT NULL
          AND json_extract(answer, '$.at') >= ${since} AND json_extract(answer, '$.at') < ${until}
          AND json_extract(answer, '$.option') IN ('done', 'failed')`);
      return rows.map((r) => ({
        failed: r.option === 'failed',
        verified_in: /^## Evidence\n- Verified in: ([a-z_]+)$/m.exec(r.context)?.[1] ?? null,
      }));
    },

    /**
     * The project's pre-merge gate hold tasks (VM-1700: the task whose `pre_gate.hold` is its own key): every pending
     * one and those settled in `[since, until)`.
     */
    preGates(projectId: string, since: string, until: string): CyclePreGateRow[] {
      return db.all<CyclePreGateRow>(sql`
        SELECT json_extract(pre_gate, '$.state') AS state, json_extract(pre_gate, '$.held_at') AS held_at,
          json_extract(pre_gate, '$.settled_at') AS settled_at
        FROM tasks
        WHERE project_id = ${projectId} AND type = 'merge' AND pre_gate IS NOT NULL
          AND json_extract(pre_gate, '$.hold') = key
          AND (json_extract(pre_gate, '$.state') = 'pending'
            OR (json_extract(pre_gate, '$.settled_at') >= ${since} AND json_extract(pre_gate, '$.settled_at') < ${until}))`);
    },

    /** When each of `taskIds` last moved into review (`task.updated` with `to: review`, VM-1606); absent = never. */
    reviewEnteredAt(taskIds: readonly string[]): Record<string, string> {
      const out: Record<string, string> = {};
      for (let i = 0; i < taskIds.length; i += 500) {
        const ids = taskIds.slice(i, i + 500);
        // `+type`: by task, not through the type index, which holds every task change ever made (VM-3081).
        const rows = db.all<{ task_id: string; ts: string }>(sql`
          SELECT task_id, max(ts) AS ts FROM events
          WHERE +type = 'task.updated' AND task_id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )}) AND json_extract(data, '$.to') = 'review'
          GROUP BY task_id`);
        for (const r of rows) out[r.task_id] = r.ts;
      }
      return out;
    },

    /** Task moves into review, to ready and verifications in `[since, until)`, oldest first. */
    taskMoves(projectId: string, since: string, until: string): CycleTaskMoveRow[] {
      return db.all<CycleTaskMoveRow>(sql`
        SELECT ts, task_id, action, "from", "to", run_status FROM (
          SELECT seq, ts, task_id,
            json_extract(data, '$.action') AS action,
            json_extract(data, '$.from') AS "from",
            json_extract(data, '$.to') AS "to",
            json_extract(data, '$.run_status') AS run_status
          FROM events
          WHERE type = 'task.updated' AND project_id = ${projectId} AND ts >= ${since} AND ts < ${until}
            AND task_id IS NOT NULL
        )
        WHERE "to" IN ('review', 'ready', 'verified') OR action = 'verify'
        ORDER BY seq`);
    },
  };
}

export type CycleStatsRepository = ReturnType<typeof cycleStatsRepository>;
