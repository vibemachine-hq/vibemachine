// VM-1993 (race-): the owner's or a controller's status ACTIONS on a task a running run holds (cancel, block, reopen —
// the board's buttons, `vibem task cancel|block|reopen`) do not steer the run, while the same move as a status edit
// (PATCH status) or a release does. The run keeps building a cancelled or reopened task (and keeps it in task_ids).
// Expected (SPEC §4 "Free edits by the owner and controllers", VM-344: "A run holding the task is never orphaned: a
// running one is steered off it …"; API.md task actions: a release by the owner steers the holders off it).
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let svc: TaskService;
let projectId: string;
let steered: string[];
const owner: TaskActor = { kind: 'owner', actor: 'owner' };

beforeEach(() => {
  db = memoryDb();
  steered = [];
  svc = new TaskService({ db, steerRun: (runId) => void steered.push(runId) });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => db.close());

function heldInProgress(): { t: Task; run: Run } {
  const t = db.repos.tasks.create({ project_id: projectId, title: 'Held', status: 'ready' } as never) as Task;
  const r = db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [t.id],
  } as never);
  const run = db.repos.runs.update(r.id, { status: 'running' } as never) as Run;
  svc.act(db.repos.tasks.get(t.id)!, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' });
  return { t: db.repos.tasks.get(t.id)!, run };
}

describe('owner actions on a task a running run holds steer the run like a status edit (VM-1993)', () => {
  it('the status edit steers the holder (reference behaviour)', () => {
    const { t, run } = heldInProgress();
    svc.update(t, { status: 'cancelled', reason: 'not needed any more' } as never, owner);
    expect(steered).toEqual([run.id]);
  });

  for (const [action, note] of [
    ['cancel', 'not needed any more'],
    ['block', 'waits for a product decision'],
    ['reopen', 'start over from the spec'],
  ] as const) {
    it(`the owner's ${action} steers the holder too`, () => {
      const { t, run } = heldInProgress();
      svc.act(t, action, owner, note);
      expect({ status: db.repos.tasks.get(t.id)!.status, steered }).toMatchObject({ steered: [run.id] });
    });
  }
});
