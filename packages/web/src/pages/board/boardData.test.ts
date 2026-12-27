// The board's cached tasks (VM-3078): the first load has the open and the newest closed tasks, a change of one task loads
// that task alone, and older closed tasks join on demand with the counts unchanged.
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { Task, TaskBoard, TaskBoardQuery } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { domainsOf } from '../../lib/events.js';
import { LiveRefresh } from '../../lib/live-refresh.js';
import {
  boardKey,
  type BoardApi,
  type BoardData,
  type BoardTask,
  loadBoard,
  loadOlder,
  newestTask,
  setBoardTasks,
  wholeTask,
} from './boardData.js';
import { upsert } from './model.js';

const P = 'P1';
const NEWEST = 3;
const at = (n: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + n * 1000).toISOString();

/** A master with `done` finished tasks and two open ones, answering like `tasks/board.ts` there. */
function fakeMaster(done = 10) {
  let clock = 1000;
  const tasks: BoardTask[] = [];
  const deleted: { id: string; at: string }[] = [];
  const add = (n: number, status: Task['status'], stamp: string) =>
    tasks.push({
      id: `T${n}`,
      key: `SH-${n}`,
      title: `Task ${n}`,
      status,
      version: 1,
      depends_on: [],
      labels: [],
      updated_at: stamp,
      done_at: status === 'done' ? stamp : null,
    } as unknown as BoardTask);
  for (let n = 1; n <= done; n++) add(n, 'done', at(n));
  add(done + 1, 'ready', at(done + 1));
  add(done + 2, 'in_progress', at(done + 2));
  const answers: TaskBoard[] = [];
  const queries: TaskBoardQuery[] = [];
  const api = {
    ops: {
      getTaskBoard: async ({ query = {} }: { query?: TaskBoardQuery }) => {
        queries.push(query);
        const closed = tasks.filter((t) => t.status === 'done');
        const base = {
          counts: { open: tasks.length - closed.length, done: closed.length, cancelled: 0 },
          deleted: [] as string[],
          closed_since: null as string | null,
          as_of: at(clock),
        };
        let answer: TaskBoard;
        if (query.since) {
          const since = query.since;
          answer = {
            ...base,
            delta: true,
            complete: null,
            items: tasks.filter((t) => t.updated_at >= since),
            deleted: deleted.filter((d) => d.at >= since).map((d) => d.id),
          };
        } else if (query.closed === 'all' || closed.length <= NEWEST)
          answer = { ...base, delta: false, complete: true, items: [...tasks] };
        else {
          const newest = closed.slice(-NEWEST);
          const items = tasks.filter((t) => t.status !== 'done' || newest.includes(t));
          answer = { ...base, delta: false, complete: false, closed_since: newest[0]!.done_at, items };
        }
        answers.push(answer);
        return answer;
      },
    },
  } as unknown as BoardApi;
  return {
    api,
    answers,
    queries,
    tasks,
    change(id: string, patch: Partial<BoardTask>) {
      clock += 10;
      const i = tasks.findIndex((t) => t.id === id);
      return (tasks[i] = { ...tasks[i]!, ...patch, version: tasks[i]!.version + 1, updated_at: at(clock) });
    },
    remove(id: string) {
      clock += 10;
      tasks.splice(
        tasks.findIndex((t) => t.id === id),
        1,
      );
      deleted.push({ id, at: at(clock) });
    },
  };
}

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient();
});
afterEach(() => client.clear());
const data = () => client.getQueryData<BoardData>(boardKey(P))!;
const ids = () => data().tasks.map((t) => t.id);
const load = async (api: BoardApi) =>
  client.setQueryData<BoardData>(boardKey(P), await loadBoard(client, P, undefined, api));

describe('the board cache (VM-3078)', () => {
  it('a live change of one task loads that task, not the list', async () => {
    vi.useFakeTimers();
    const master = fakeMaster(50);
    const observer = new QueryObserver<BoardData>(client, {
      queryKey: boardKey(P),
      queryFn: ({ signal }) => loadBoard(client, P, signal, master.api),
    });
    const off = observer.subscribe(() => undefined);
    const refresh = new LiveRefresh(client, () => false);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(ids()).toEqual(['T48', 'T49', 'T50', 'T51', 'T52']);
      await vi.advanceTimersByTimeAsync(5000);
      master.change('T51', { title: 'Renamed', status: 'review' });
      refresh.touch(domainsOf('task.updated'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(master.answers).toHaveLength(2);
      expect(master.answers[1]).toMatchObject({ delta: true, items: [{ id: 'T51' }] });
      expect(master.answers[1]!.items).toHaveLength(1);
      expect(data().tasks.find((t) => t.id === 'T51')).toMatchObject({ title: 'Renamed', status: 'review' });
      expect(ids()).toEqual(['T48', 'T49', 'T50', 'T51', 'T52']);
    } finally {
      refresh.stop();
      off();
      vi.useRealTimers();
    }
  });

  it('counts the closed tasks it has not loaded, through changes, deletes and the older ones joining', async () => {
    const master = fakeMaster(10);
    await load(master.api);
    expect(data()).toMatchObject({ complete: false, older: { done: 7, cancelled: 0 }, closedSince: at(8) });
    // An old task changes: it joins the list and is no longer among those not loaded.
    master.change('T2', { title: 'Old, renamed' });
    master.remove('T1');
    master.remove('T12');
    await load(master.api);
    expect(data().older.done).toBe(5);
    expect(ids().sort()).toEqual(['T10', 'T11', 'T2', 'T8', 'T9']);

    await loadOlder(client, P, undefined, master.api);
    expect(data()).toMatchObject({ complete: true, older: { done: 0, cancelled: 0 }, closedSince: at(8) });
    expect(ids().sort()).toEqual(master.tasks.map((t) => t.id).sort());
    master.remove('T3');
    await load(master.api);
    expect(master.queries.at(-1)).toMatchObject({ closed: 'all' });
    expect(master.answers.at(-1)!.delta).toBe(true);
    expect(ids().sort()).toEqual(master.tasks.map((t) => t.id).sort());
  });

  it('loads everything again when its tasks do not add up to the counts', async () => {
    const master = fakeMaster(10);
    await load(master.api);
    // A task the master no longer has, without a word about it.
    setBoardTasks(client, P, (l) => [...l, { ...l[0]!, id: 'GHOST', status: 'ready' }]);
    await load(master.api);
    expect(master.answers.map((a) => a.delta)).toEqual([false, true, false]);
    expect(ids()).not.toContain('GHOST');
  });

  it('keeps the newer copy a change made here left, whatever answer arrives after it', async () => {
    const master = fakeMaster(2);
    await load(master.api);
    const late = await master.api.ops.getTaskBoard({ params: { id: P }, query: {} });
    const moved = master.change('T3', { status: 'review' });
    setBoardTasks(client, P, (l) => upsert(l, moved));
    const slow = { ops: { getTaskBoard: async () => late } } as unknown as BoardApi;
    await loadOlder(client, P, undefined, slow);
    expect(data().tasks.find((t) => t.id === 'T3')).toMatchObject({ status: 'review', version: 2 });
  });
});

it('a card is no whole task; a newer card brings its fields into the loaded one and leaves the texts', () => {
  const card = { id: 'T', version: 3, title: 'New', merged: null } as unknown as BoardTask;
  const whole = { id: 'T', version: 2, title: 'Old', description: 'Text', merged: { a: 1 } } as unknown as Task;
  expect(wholeTask(card)).toBeUndefined();
  expect(newestTask(undefined, card)).toBeUndefined();
  expect(newestTask(whole, card)).toMatchObject({ title: 'New', description: 'Text', version: 3, merged: { a: 1 } });
  expect(newestTask({ ...whole, version: 3 }, card)?.title).toBe('Old');
});
