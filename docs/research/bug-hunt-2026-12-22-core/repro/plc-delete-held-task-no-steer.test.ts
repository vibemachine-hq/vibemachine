// VM-2222: deleting a task leaves the runs that hold it alone (tasks/service.ts doDelete): a running run is not steered
// off it and keeps building a task that no longer exists (its review answers 404), and a queued one keeps the deleted id
// in its `task_ids`. VM-344 and VM-2023 steer the holders on every other way the owner or a controller takes a task away.
// Expected: SPEC §4.3 "Free edits by the owner and controllers": "A run holding the task is never orphaned: a running one
// is steered off it …, one that has not started yet loses it from its `task_ids`".
import type { Run, RunStatus, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let svc: TaskService;
let projectId: string;
let steered: { run: string; text: string }[];
const owner: TaskActor = { kind: 'owner', actor: 'owner' };

beforeEach(() => {
  db = memoryDb();
  steered = [];
  svc = new TaskService({ db, steerRun: (run, text) => void steered.push({ run, text }) });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => db.close());

function held(status: RunStatus): { t: Task; run: Run } {
  const t = db.repos.tasks.create({ project_id: projectId, title: 'Held', status: 'ready' } as never) as Task;
  const r = db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [t.id],
  } as never);
  const run = db.repos.runs.update(r.id, { status } as never) as Run;
  if (status === 'running') {
    svc.act(db.repos.tasks.get(t.id)!, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' });
  }
  return { t: db.repos.tasks.get(t.id)!, run };
}

it('a running run is steered off a task the owner deletes', () => {
  const { t, run } = held('running');
  svc.delete(t, owner);
  expect(db.repos.tasks.get(t.id)).toBeUndefined();
  expect(steered.map((s) => s.run), 'the run goes on building the deleted task').toEqual([run.id]);
});

it('a queued run loses a deleted task from its task_ids', () => {
  const { t, run } = held('queued');
  svc.delete(t, owner);
  expect(db.repos.runs.get(run.id)!.task_ids).toEqual([]);
});

it('control: a cancel steers the running run and takes the task from the queued one', () => {
  const a = held('running');
  const b = held('queued');
  svc.act(a.t, 'cancel', owner, 'not needed any more');
  svc.act(b.t, 'cancel', owner, 'not needed any more');
  expect(steered.map((s) => s.run)).toEqual([a.run.id]);
  expect(steered[0]!.text).toContain('Stop working on it');
  expect(db.repos.runs.get(b.run.id)!.task_ids).toEqual([]);
});
