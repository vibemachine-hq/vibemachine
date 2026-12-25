// Several tasks at once (VM-2825): selection rules, the plan of a step, sending, undo and lane moves.
import type { LaneView, Task } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { describe, expect, it, vi } from 'vitest';
import {
  bulkRefusal,
  labelCounts,
  outcomeText,
  planLane,
  planStep,
  rangeIds,
  refusalGroups,
  runLane,
  runStep,
  runUndo,
  sendUnits,
  statusBack,
  statusChoices,
  stillShown,
} from './bulkTasks.js';
import type { BoardClient } from './model.js';

const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `T${n}`,
    key: `SH-${n}`,
    version: n,
    status: 'ready',
    priority: 2,
    milestone_id: null,
    labels: [],
    owner_review: false,
    ...over,
  }) as unknown as Task;
const client = (ops: Record<string, unknown>) => ({ ops }) as unknown as BoardClient;
type Op = { op: string; id: string; patch?: object; action?: string; expected_version?: number };

describe('selection', () => {
  it('a Shift range runs both ways in the order shown; without a last row on screen it is one row', () => {
    const ids = ['a', 'b', 'c', 'd'];
    expect(rangeIds(ids, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(rangeIds(ids, 'c', 'a')).toEqual(['a', 'b', 'c']);
    expect(rangeIds(ids, null, 'c')).toEqual(['c']);
    expect(rangeIds(ids, 'gone', 'c')).toEqual(['c']);
  });

  it('a changed filter keeps what is still shown and counts the rest', () => {
    const { kept, hidden } = stillShown(new Set(['a', 'b', 'c']), ['c', 'd']);
    expect([...kept]).toEqual(['c']);
    expect(hidden).toBe(2);
  });
});

describe('planStep', () => {
  it('sends the version shown, leaves out tasks that are already so and names refused moves', () => {
    const p = planStep({ kind: 'priority', priority: 0 }, [task(1), task(2, { priority: 0 })]);
    expect(p.units.flatMap((u) => u.ops)).toEqual([
      { op: 'update', id: 'T1', expected_version: 1, patch: { priority: 0 } },
    ]);
    expect(p.same.map((t) => t.key)).toEqual(['SH-2']);
    const s = planStep({ kind: 'status', to: 'backlog' }, [task(1), task(2, { status: 'done' })]);
    expect(s.units[0]!.ops[0]).toMatchObject({ op: 'action', action: 'unready' });
    expect(s.refused[0]).toMatchObject({ key: 'SH-2', reason: expect.stringContaining('Only ready tasks') });
  });

  it('linked tasks go without a version: deleting one changes the other within the step', () => {
    const tasks = [task(1), task(2, { depends_on: ['T1'] }), task(3, { parent_id: 'elsewhere' })];
    const versions = (kind: 'delete' | 'cancel') =>
      planStep({ kind }, tasks).units.map((u) => (u.ops[0] as Op).expected_version);
    expect(versions('delete')).toEqual([undefined, undefined, 3]);
    expect(versions('cancel')).toEqual([undefined, undefined, 3]);
  });

  it('labels are added to and taken from each task’s own', () => {
    const tasks = [task(1, { labels: ['ui'] }), task(2, { labels: ['api'] })];
    const ops = (add: boolean) =>
      planStep({ kind: 'label', add, label: 'ui' }, tasks).units.map((u) => (u.ops[0] as Op).patch);
    expect(ops(true)).toEqual([{ labels: ['api', 'ui'] }]);
    expect(ops(false)).toEqual([{ labels: [] }]);
    expect(labelCounts(tasks)).toEqual([
      { label: 'api', count: 1 },
      { label: 'ui', count: 1 },
    ]);
  });

  it('the Status menu offers what a selected task can reach, never blocked or cancelled', () => {
    const c = statusChoices([task(1), task(2, { status: 'backlog' })]);
    expect(c.find((x) => x.status === 'ready')?.count).toBe(1);
    expect(c.find((x) => x.status === 'done')?.count).toBe(2);
    expect(c.map((x) => x.status)).not.toContain('blocked');
    expect(c.map((x) => x.status)).not.toContain('cancelled');
  });
});

describe('sending and undo', () => {
  it('reports each task; the refused ones carry the reason and undo covers the changed ones', async () => {
    const bulkTasks = vi.fn(async ({ body }: { body: { ops: Op[] } }) => ({
      results: body.ops.map((o, index) =>
        o.id === 'T2'
          ? { index, ok: false, error: { code: 'version_conflict', message: 'stale' } }
          : { index, ok: true, task: task(1, { priority: 0, version: 9 }) },
      ),
    }));
    const o = await runStep({ kind: 'priority', priority: 0 }, [task(1), task(2)], client({ bulkTasks }));
    expect(outcomeText(o)).toBe('Priority P0: 1 changed, 1 refused.');
    expect(o.refused).toEqual([{ id: 'T2', key: 'SH-2', reason: expect.stringContaining('changed meanwhile') }]);
    await runUndo(o.title, o.undo!, client({ bulkTasks }));
    expect(bulkTasks.mock.calls[1]![0].body.ops).toEqual([
      { op: 'update', id: 'T1', expected_version: 9, patch: { priority: 2 } },
    ]);
  });

  it('a failed request refuses its own tasks only; a task’s operations stay in one request', async () => {
    let n = 0;
    const bulkTasks = vi.fn(async ({ body }: { body: { ops: Op[] } }) => {
      if (n++ === 0) throw new ApiError(403, 'forbidden', 'not allowed');
      return { results: body.ops.map((_, index) => ({ index, ok: true, task: task(3) })) };
    });
    const two = (t: Task) => ({
      task: t,
      ops: [
        { op: 'action' as const, id: t.id, action: 'reopen' as const },
        { op: 'action' as const, id: t.id, action: 'unready' as const },
      ],
    });
    const r = await sendUnits([two(task(1)), two(task(3))], client({ bulkTasks }), 3);
    expect(bulkTasks.mock.calls.map((c) => c[0].body.ops.length)).toEqual([2, 2]);
    expect(r.refused.map((x) => x.key)).toEqual(['SH-1']);
    expect(refusalGroups(r.refused)[0]!.reason).toMatch(/not allowed/i);
    expect(r.changed.map((x) => x.before.key)).toEqual(['SH-3']);
  });

  it('cancelled tasks go back to ready or backlog; a status a run gave cannot be set back; deletes have no undo', async () => {
    expect(statusBack('cancelled', 'backlog')).toEqual(['reopen', 'unready']);
    expect(statusBack('ready', 'done')).toEqual(['done']);
    expect(statusBack('cancelled', 'in_progress')).toBeNull();
    const bulkTasks = async ({ body }: { body: { ops: Op[] } }) => ({
      results: body.ops.map((o, index) => ({
        index,
        ok: true,
        ...(o.op === 'delete' ? {} : { task: { ...task(1), id: o.id, status: 'cancelled' } }),
      })),
    });
    const tasks = [task(1), task(2, { status: 'in_progress' })];
    const cancel = await runStep({ kind: 'cancel' }, tasks, client({ bulkTasks }));
    expect(cancel.undo).toMatchObject({ left: 1, units: [{ ops: [{ action: 'reopen' }] }] });
    const del = await runStep({ kind: 'delete' }, tasks, client({ bulkTasks }));
    expect(outcomeText(del)).toBe('Delete tasks: 2 deleted.');
    expect(del.undo).toBeNull();
  });
});

describe('lanes', () => {
  const lane = (key: string, ids: string[], listed = ids) =>
    ({
      id: key,
      key,
      name: key,
      version: 1,
      task_ids: listed,
      tasks: ids.map((id) => ({ id })),
    }) as unknown as LaneView;
  const a = lane('A', ['T1', 'T2'], ['T1']);
  const b = lane('B', []);

  it('leaves the old lane, joins the new one; inherited and finished tasks are refused', () => {
    const p = planLane(b, [task(1), task(2), task(3, { status: 'done' }), task(4)], [a, b]);
    expect(p.leave.map((l) => [l.lane.key, l.tasks.map((t) => t.key)])).toEqual([['A', ['SH-1']]]);
    expect(p.join.map((t) => t.key)).toEqual(['SH-1', 'SH-4']);
    expect(p.refused.map((r) => r.key)).toEqual(['SH-2', 'SH-3']);
  });

  it('a target that refuses puts the tasks back into the lane they left', async () => {
    const updateLane = vi.fn(async ({ params, body }: { params: { lane: string }; body: object }) => {
      if (params.lane === 'B') throw new ApiError(409, 'conflict', 'unfinished dependency');
      return { ...a, version: 'tasks' in body ? 3 : 2 };
    });
    const o = await runLane('P', b, [task(1)], [a, b], client({ updateLane }));
    expect(o.changed).toEqual([]);
    expect(o.refused[0]!.reason).toMatch(/Lane B: unfinished dependency/i);
    expect(updateLane.mock.calls[2]).toEqual([
      { params: { id: 'P', lane: 'A' }, body: { tasks: ['T1'] } },
      { ifVersion: 2 },
    ]);
  });
});

it('only the owner and a controller may change tasks', () => {
  expect(bulkRefusal('owner')).toBeNull();
  expect(bulkRefusal('controller:P')).toBeNull();
  expect(bulkRefusal(undefined)).toBeNull();
  expect(bulkRefusal('read')).toContain('Only the owner');
});
