// VM-2222: deleting the last open subtask leaves its parent `ready` without open subtasks: the parent never completes and
// is handed to a dev run as ordinary work, although its subtasks did all of it. Cancelling, detaching or moving that
// subtask completes the parent (VM-108, VM-1312); `doDelete` (tasks/service.ts) has no `settleParent`.
// Expected: SPEC §4.3 "Parent tasks": the parent settles when its last open subtask leaves it (VM-1312).
import type { Project, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const owner: TaskActor = { kind: 'owner', actor: 'owner' };
let mdb: MasterDatabase;
let tasks: TaskService;
let p: Project;
let parent: Task;
let last: Task;

beforeEach(() => {
  mdb = memoryDb();
  tasks = new TaskService({ db: mdb, events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }) });
  p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  parent = tasks.create(p.id, { title: 'Checkout' }, owner);
  const first = tasks.create(p.id, { title: 'Cart page', parent_id: parent.id }, owner);
  last = tasks.create(p.id, { title: 'Gift cards (dropped)', parent_id: parent.id }, owner);
  tasks.act(first, 'done', owner, 'works');
  expect(mdb.repos.tasks.get(parent.id)!.status).toBe('ready');
});
afterEach(() => mdb.close());

const leave = {
  cancelled: () => void tasks.act(last, 'cancel', owner, 'not needed'),
  detached: () => void tasks.update(last, { parent_id: null }, owner),
  deleted: () => tasks.delete(last, owner),
  'deleted in a bulk request': () => {
    expect(tasks.bulk([{ op: 'delete', id: last.id }], null, owner).results).toMatchObject([{ ok: true }]);
  },
};

describe.each(['cancelled', 'detached', 'deleted', 'deleted in a bulk request'] as const)(
  'the last open subtask is %s',
  (how) => {
    it('the parent completes and is no dev work', () => {
      leave[how]();
      const next = tasks.next(p.id, 'dev').task?.key;
      expect({ parent: mdb.repos.tasks.get(parent.id)!.status, dev_gets_parent: next === parent.key }).toEqual({
        parent: 'done',
        dev_gets_parent: false,
      });
    });
  },
);
