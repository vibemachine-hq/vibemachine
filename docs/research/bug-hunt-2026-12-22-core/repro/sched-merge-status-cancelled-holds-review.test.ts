// VM-2222: the owner or a controller cancels a merge task by a status edit (`vibem task set <KEY> --status cancelled`,
// PATCH /tasks/:id): `setStatus` skips `releaseCancelledMerge`, which the cancel action runs (VM-661). The run's review
// tasks keep depending on the cancelled merge task: no test run ever takes them, a rejected one is no dev work either.
// Expected: SPEC §6.5 "cancelling such a merge task … drops it from those tasks' depends_on again"; §4.3 VM-344: the
// bookkeeping of a status edit follows the target. The edit also skips `cycleMoved`: a cancelled dev task stays in the
// filling work cycle (SPEC §6.2, VM-1607).
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { cycleState } from '../../../../packages/master/src/tasks/review-gate.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const owner: TaskActor = { kind: 'owner', actor: 'owner' };
let mdb: MasterDatabase;
let tasks: TaskService;
let p: Project;
let work: Task;
let merge: Task;

beforeEach(() => {
  mdb = memoryDb();
  tasks = new TaskService({ db: mdb, events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }) });
  p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  work = mdb.repos.tasks.create({ project_id: p.id, title: 'feature', status: 'review' } as never) as Task;
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [work.id],
  } as never) as Run;
  mdb.repos.runs.update(run.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
  // The merge task of the run's branch (a conflict, or filed by hand): the run's review tasks wait for it (VM-654).
  merge = tasks.create(
    p.id,
    { title: `Merge vibem/run-${run.id} into develop (code)`, type: 'merge', description: 'conflict' },
    owner,
  );
  expect(mdb.repos.tasks.get(work.id)!.depends_on).toEqual([merge.id]);
});
afterEach(() => mdb.close());

const cancel = {
  'cancel action': () => tasks.act(merge, 'cancel', owner, 'the branch was merged by hand'),
  'status edit': () =>
    tasks.update(merge, { status: 'cancelled', reason: 'the branch was merged by hand' } as never, owner),
};

describe.each(['cancel action', 'status edit'] as const)('a merge task cancelled by the %s', (how) => {
  it("no longer holds the run's review task: a test run takes it", () => {
    cancel[how]();
    expect(mdb.repos.tasks.get(merge.id)!.status).toBe('cancelled');
    const next = tasks.next(p.id, 'test', { explain: true });
    expect({ next: next.task?.key ?? null, reason: next.reason }).toEqual({ next: work.key, reason: undefined });
  });

  it('a task rejected afterwards is dev work again', () => {
    cancel[how]();
    tasks.act(mdb.repos.tasks.get(work.id)!, 'reject', owner, 'broken');
    const next = tasks.next(p.id, 'dev', { explain: true });
    expect({ next: next.task?.key ?? null, reason: next.reason }).toEqual({ next: work.key, reason: undefined });
  });
});

describe.each(['cancel action', 'status edit'] as const)('a dev task cancelled by the %s', (how) => {
  it('leaves the filling work cycle (SPEC §6.2, VM-1607)', () => {
    const run = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const t = tasks.create(p.id, { title: 'dropped later' }, owner);
    tasks.act(t, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' });
    const started = mdb.repos.tasks.get(t.id)!;
    expect(started).toMatchObject({ status: 'in_progress', cycle_seq: 1 });
    if (how === 'cancel action') tasks.act(started, 'cancel', owner, 'not needed');
    else tasks.update(started, { status: 'cancelled', reason: 'not needed' } as never, owner);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'cancelled', cycle_seq: null });
  });
});

it('the stuck review task also keeps counting for the dev gate', () => {
  cancel['status edit']();
  const testable = tasks.next(p.id, 'test').task !== null;
  const counted = cycleState(mdb.repos, p.id, { max_hours: 1 }).review > 0;
  // Counted as work a test pass clears only when a test run can take it.
  expect({ testable, counted }).not.toEqual({ testable: false, counted: true });
});
