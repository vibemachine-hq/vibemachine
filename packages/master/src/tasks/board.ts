/**
 * What the board loads (VM-3078). A project keeps thousands of closed tasks, so a page opens with the open tasks and the
 * newest closed ones, without long texts, and later asks only for what changed since its last answer.
 */
import type { Task, TaskBoard, TaskBoardQuery, TaskCard } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

/** Closed tasks in a first load. */
export const NEWEST_CLOSED = 100;
/** A delta starts this much before the last answer, so a clock set back a little loses no change. */
const OVERLAP_MS = 2_000;

type Repos = Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'events'>>;

const keyNumber = (key: string) => Number(key.slice(key.lastIndexOf('-') + 1));
const isClosed = (t: TaskCard) => t.status === 'done' || t.status === 'cancelled';
const closedAt = (t: TaskCard) => t.done_at ?? t.updated_at;

export class TaskBoardReader {
  /** An answer from before this master started may predate a migration that changed tasks: no delta builds on it. */
  private readonly startedAt: number;

  constructor(
    private readonly repos: Repos,
    private readonly now: () => number,
  ) {
    this.startedAt = now();
  }

  read(projectId: string, query: TaskBoardQuery): TaskBoard {
    const now = this.now();
    const as_of = new Date(now - OVERLAP_MS).toISOString();
    const counts = this.repos.tasks.boardCounts(projectId);
    const since = query.since;
    if (since !== undefined && this.canFollow(projectId, since, now)) {
      return {
        delta: true,
        items: this.withDependencies(projectId, this.repos.tasks.cards(projectId, { since })),
        deleted: (this.repos.events?.list({ project_id: projectId, type: 'task.deleted', since }) ?? []).flatMap((e) =>
          typeof e.data.id === 'string' ? [e.data.id] : [],
        ),
        counts,
        complete: null,
        closed_since: null,
        as_of,
      };
    }
    const closed = counts.done + counts.cancelled;
    if (query.closed === 'all' || closed <= NEWEST_CLOSED) {
      const items = this.repos.tasks.cards(projectId);
      return { delta: false, items, deleted: [], counts, complete: true, closed_since: null, as_of };
    }
    const newest = this.repos.tasks.cards(projectId, { newest: NEWEST_CLOSED });
    return {
      delta: false,
      items: this.withDependencies(projectId, [...this.repos.tasks.cards(projectId, { open: true }), ...newest]),
      deleted: [],
      counts,
      complete: false,
      closed_since: closedAt(newest[0]!),
      as_of,
    };
  }

  /** Whether the changes since `since` can all be told: a deleted milestone clears its tasks' link without a trace on them. */
  private canFollow(projectId: string, since: string, now: number): boolean {
    const at = Date.parse(since);
    if (!this.repos.events || at > now || at < this.startedAt - OVERLAP_MS) return false;
    return !this.repos.events.list({ project_id: projectId, type: 'milestone.deleted', since, limit: 1 }).length;
  }

  /** `items` and the tasks its open ones depend on (whether a card still waits is told from them), in key order. */
  private withDependencies(projectId: string, items: TaskCard[]): TaskCard[] {
    const have = new Set(items.map((t) => t.id));
    const missing = new Set(items.flatMap((t) => (isClosed(t) ? [] : t.depends_on.filter((id) => !have.has(id)))));
    const all = missing.size ? [...items, ...this.repos.tasks.cards(projectId, { ids: [...missing] })] : items;
    return [...all].sort((a, b) => keyNumber(a.key) - keyNumber(b.key));
  }
}

/** The tasks of the same project a task's page names. */
export function linkedCards(repos: Repos, task: Task): TaskCard[] {
  const hold = task.pre_gate ? repos.tasks.getByKey(task.pre_gate.hold)?.id : undefined;
  const ids = [...task.depends_on, task.parent_id, task.for_task_id, task.duplicate_of, hold].filter((x) => !!x);
  const byId = new Map(
    [
      ...repos.tasks.cards(task.project_id, { ids: ids as string[] }),
      ...repos.tasks.cards(task.project_id, { linkedTo: task.id }),
    ].map((t) => [t.id, t]),
  );
  byId.delete(task.id);
  return [...byId.values()];
}
