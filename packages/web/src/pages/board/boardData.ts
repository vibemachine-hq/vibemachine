/**
 * The board's tasks in the browser (VM-3078): one cached {@link BoardData} per project under {@link boardKey}. It starts
 * with the open tasks and the newest closed ones, takes in only what changed after that, and gets the older closed tasks
 * once a view needs them ({@link loadOlder}). Cards have no long texts: `GET /tasks/:id` has those.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { Task, TaskBoard, TaskCard } from '@vibem/shared';
import { api as defaultApi } from '../../lib/api.js';

/** A task as the board holds it: a card, or a whole task (the answer of a change made here). */
export type BoardTask = TaskCard & Partial<Omit<Task, keyof TaskCard>>;

export interface BoardData {
  tasks: BoardTask[];
  /** Every task of the project is in `tasks`. */
  complete: boolean;
  /** Closed tasks not in `tasks`, by status. */
  older: { done: number; cancelled: number };
  /** The first load left out the tasks closed before this time; null: none. Kept once those are loaded too. */
  closedSince: string | null;
  /** The master's mark for asking what changed since; null: load everything again. */
  asOf: string | null;
}

export type BoardApi = { ops: Pick<typeof defaultApi.ops, 'getTaskBoard'> };

export const boardKey = (projectId: string) => ['tasks', 'board', projectId] as const;

const NONE = { done: 0, cancelled: 0 };

/** Board data holding every task of a project. */
export const boardData = (tasks: readonly BoardTask[]): BoardData => ({
  tasks: [...tasks],
  complete: true,
  older: NONE,
  closedSince: null,
  asOf: null,
});

export const isClosedTask = (t: Pick<Task, 'status'>) => t.status === 'done' || t.status === 'cancelled';
/** When a closed task closed. */
export const closedAt = (t: Pick<Task, 'done_at' | 'updated_at'>) => t.done_at ?? t.updated_at;

/** Whether the first load showed `t`: open, or closed recently enough. Older ones may be loaded for another view. */
export const inFirstLoad = (t: BoardTask, closedSince: string | null) =>
  !closedSince || !isClosedTask(t) || closedAt(t) >= closedSince;

/** `t` as a whole task, or undefined when only its card is loaded. */
export const wholeTask = (t: BoardTask | undefined): Task | undefined =>
  t && t.description !== undefined ? (t as Task) : undefined;

/** The newer of a loaded task and its copy on the board (a move just landed); a card updates only its own fields. */
export function newestTask(loaded: Task | undefined, listed: BoardTask | undefined): Task | undefined {
  if (!loaded) return wholeTask(listed);
  if (!listed || listed.version <= loaded.version) return loaded;
  return { ...loaded, ...listed, merged: listed.merged ?? loaded.merged ?? null };
}

/** `cur` with a master's answer in it. A copy changed here meanwhile wins over an older one of the answer. */
export function mergeBoard(cur: BoardData | undefined, answer: TaskBoard): BoardData {
  const had = new Map(cur?.tasks.map((t) => [t.id, t]));
  const newer = (t: TaskCard): BoardTask => {
    const mine = had.get(t.id);
    return mine && mine.version > t.version ? mine : t;
  };
  let tasks: BoardTask[];
  if (answer.delta) {
    const gone = new Set(answer.deleted);
    const changed = new Map(answer.items.map((t) => [t.id, newer(t)]));
    tasks = (cur?.tasks ?? []).filter((t) => !gone.has(t.id)).map((t) => changed.get(t.id) ?? t);
    tasks.push(...[...changed.values()].filter((t) => !had.has(t.id)));
  } else tasks = answer.items.map(newer);
  const complete = answer.complete ?? cur?.complete ?? false;
  const loaded = (status: string) => tasks.filter((t) => t.status === status).length;
  return {
    tasks,
    complete,
    older: complete
      ? NONE
      : {
          done: Math.max(0, answer.counts.done - loaded('done')),
          cancelled: Math.max(0, answer.counts.cancelled - loaded('cancelled')),
        },
    closedSince: answer.closed_since ?? cur?.closedSince ?? null,
    asOf: answer.as_of,
  };
}

/** Whether the tasks held do not add up to the master's counts: something was missed, so load them again. */
function drifted(data: BoardData, counts: TaskBoard['counts']): boolean {
  const open = data.tasks.filter((t) => !isClosedTask(t)).length;
  const closed = data.tasks.length - open;
  return open !== counts.open || (data.complete && closed !== counts.done + counts.cancelled);
}

/** The first load of a board, or what changed since the data in the cache. */
export async function loadBoard(
  client: QueryClient,
  projectId: string,
  signal?: AbortSignal,
  api: BoardApi = defaultApi,
): Promise<BoardData> {
  const cached = () => client.getQueryData<BoardData>(boardKey(projectId));
  const before = cached();
  const closed = before?.complete ? { closed: 'all' as const } : {};
  const ask = (since: string | null | undefined) =>
    api.ops.getTaskBoard(
      { params: { id: projectId }, query: { ...closed, ...(since ? { since } : {}) } },
      signal ? { signal } : undefined,
    ) as Promise<TaskBoard>;
  const answer = await ask(before?.asOf);
  if (answer.delta) {
    const now = cached();
    const merged = now && mergeBoard(now, answer);
    if (merged && !drifted(merged, answer.counts)) return merged;
    return mergeBoard(cached(), await ask(null));
  }
  return mergeBoard(cached(), answer);
}

/** Loads the closed tasks the first load left out into the cached board. */
export async function loadOlder(
  client: QueryClient,
  projectId: string,
  signal?: AbortSignal,
  api: BoardApi = defaultApi,
): Promise<true> {
  const answer = (await api.ops.getTaskBoard(
    { params: { id: projectId }, query: { closed: 'all' } },
    signal ? { signal } : undefined,
  )) as TaskBoard;
  client.setQueryData<BoardData>(boardKey(projectId), (cur) => mergeBoard(cur, answer));
  return true;
}

/** Changes the cached tasks of a board; nothing happens while none are loaded. */
export function setBoardTasks(
  client: QueryClient,
  projectId: string,
  change: (tasks: BoardTask[]) => BoardTask[],
): void {
  client.setQueryData<BoardData>(boardKey(projectId), (d) => d && { ...d, tasks: change(d.tasks) });
}

export const boardQuery = (projectId: string) => ({
  queryKey: boardKey(projectId),
  queryFn: ({ client, signal }: { client: QueryClient; signal: AbortSignal }) => loadBoard(client, projectId, signal),
});
