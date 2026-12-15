import { reconcileOrphanTasks, releaseRunTasks } from './release.js';
// Exclusive task claims (task VM-1772): a task one run holds is not offered to, started, reviewed, handed off,
// verified or rejected by another run (409 `taken_by_run` naming the holder); review and verify repeated by the
// holder answer the task as it is; a race loser hears who took the task and `vibem next` gives it another one.
import type { Run, RunMode, RunStatus, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { TaskService, type TaskActor } from './index.js';

let db: MasterDatabase;
let svc: TaskService;
let projectId: string;

beforeEach(() => {
  db = memoryDb();
  svc = new TaskService({ db });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => db.close());

function run(mode: RunMode, status: RunStatus = 'running', taskIds: string[] = []): Run {
  const r = db.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return db.repos.runs.update(r.id, { status } as never) as Run;
}
const as = (r: Run): TaskActor => ({ kind: 'run', actor: `run:${r.id}`, runId: r.id, mode: r.mode });
const task = (title: string, status: Task['status'] = 'ready') =>
  db.repos.tasks.create({ project_id: projectId, title, status } as never);
const fresh = (t: Task) => db.repos.tasks.get(t.id)!;

/** The error a call throws (or null). */
function refusal(fn: () => unknown): HttpError | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
}

describe('exclusive task claims (VM-1772)', () => {
  it('two test runs never verify the same task: next hands each review task to one run', () => {
    const tasks = [task('a', 'review'), task('b', 'review'), task('c', 'review')];
    const [x, y] = [run('test'), run('test')];
    const verified = new Map<string, string>();
    const refused: string[] = [];
    // Interleaved: both ask, both act — whatever the order, one task goes to one run.
    for (let i = 0; i < 3; i++) {
      for (const r of [x, y]) {
        const t = svc.next(projectId, 'test', { runId: r.id }).task;
        if (!t) continue;
        const other = r === x ? y : x;
        // The other run tries the same task first (it read it from a stale list): refused, naming the holder.
        const err = refusal(() => svc.act(fresh(t), 'verify', as(other)));
        if (err) refused.push(`${err.code}:${(err.details as { run_id?: string }).run_id === r.id}`);
        if (fresh(t).status === 'review') {
          svc.act(fresh(t), 'verify', as(r));
          expect(verified.has(t.id)).toBe(false);
          verified.set(t.id, r.id);
        }
      }
    }
    expect([...verified.keys()].sort()).toEqual(tasks.map((t) => t.id).sort());
    expect(refused.length).toBeGreaterThan(0);
    expect(new Set(refused)).toEqual(new Set(['taken_by_run:true']));
  });

  it('review and verify repeated by the holder succeed and answer the task as it is', () => {
    const t = task('work');
    const dev = run('dev');
    svc.act(fresh(t), 'start', as(dev));
    const reviewed = svc.act(fresh(t), 'review', as(dev));
    expect(reviewed.status).toBe('review');
    const again = svc.act(fresh(t), 'review', as(dev));
    expect(again).toMatchObject({ status: 'review', version: reviewed.version });

    const tester = run('test');
    expect(svc.act(fresh(t), 'verify', as(tester)).status).toBe('done');
    expect(svc.act(fresh(t), 'verify', as(tester)).status).toBe('done');
    // Another run hears who has it; once no active run holds it, the plain transition error.
    const stranger = run('dev', 'running');
    expect(refusal(() => svc.act(fresh(t), 'review', as(stranger)))?.details).toMatchObject({ run_id: dev.id });
    for (const r of [dev, tester]) db.repos.runs.update(r.id, { status: 'succeeded' } as never);
    expect(refusal(() => svc.act(fresh(t), 'review', as(stranger)))?.code).toBe('invalid_transition');
  });

  it("a race loser hears 'taken by run <id>' and next gives it another task", () => {
    const [first, second] = [task('first'), task('second')];
    const [a, b] = [run('dev'), run('dev')];
    // Both were offered the same ready task; a starts it first.
    expect(svc.next(projectId, 'dev', { runId: a.id }).task?.id).toBe(first.id);
    expect(svc.next(projectId, 'dev', { runId: b.id }).task?.id).toBe(first.id);
    svc.act(fresh(first), 'start', as(a));
    const err = refusal(() => svc.act(fresh(first), 'start', as(b)));
    expect(err?.statusCode).toBe(409);
    expect(err?.code).toBe('taken_by_run');
    expect(err?.message).toContain(`taken by dev run ${a.id}`);
    expect(err?.message).toContain('vibem next');
    expect(svc.next(projectId, 'dev', { runId: b.id }).task?.id).toBe(second.id);

    // A test run that lost the race to verify (the task is done already) hears who took it.
    const t = task('reviewed', 'review');
    const [x, y] = [run('test'), run('test')];
    svc.act(fresh(t), 'verify', as(x));
    const lost = refusal(() => svc.act(fresh(t), 'verify', as(y)));
    expect(lost?.code).toBe('taken_by_run');
    expect(lost?.message).toContain(`taken by test run ${x.id} (done)`);
  });

  it("handoff and review of a task another run holds answer 409 naming the holder; own and filed ones don't", () => {
    const t = task('held');
    const [holder, other] = [run('dev'), run('dev')];
    svc.act(fresh(t), 'start', as(holder));
    for (const call of [
      () => svc.handoff(fresh(t), 'my notes', as(other)),
      () => svc.act(fresh(t), 'review', as(other)),
    ]) {
      const err = refusal(call);
      expect(err?.statusCode).toBe(409);
      expect(err?.details).toMatchObject({ reason: 'taken_by_run', run_id: holder.id, mode: 'dev' });
    }
    // Release keeps its own refusal (VM-885), naming the holder too.
    expect(refusal(() => svc.act(fresh(t), 'release', as(other), 'not mine'))?.details).toMatchObject({
      run_id: holder.id,
    });
    expect(fresh(t).status).toBe('in_progress');
    expect(fresh(t).handoff ?? '').not.toContain('my notes');
    // The holder writes and reviews; the owner and controllers are not runs.
    svc.handoff(fresh(t), 'done: x', as(holder));
    svc.handoff(fresh(t), 'owner remark', { kind: 'owner', actor: 'owner' });
    expect(svc.act(fresh(t), 'review', as(holder)).status).toBe('review');
    // A handoff on a task in review is a signed section, not a claim (the test run's own findings).
    expect(refusal(() => svc.handoff(fresh(t), 'seen in test', as(run('test'))))).toBeNull();

    // A task a run filed itself is its own while nobody else holds it (VM-881)…
    const filed = db.repos.tasks.create({
      project_id: projectId,
      title: 'filed',
      status: 'ready',
      created_by: `run:${other.id}`,
    } as never);
    expect(refusal(() => svc.handoff(fresh(filed), 'filer notes', as(other)))).toBeNull();
  });

  it('the run that filed a task another live run holds gets 409 on handoff, review and start (VM-1940)', () => {
    const filer = run('dev');
    const filed = db.repos.tasks.create({
      project_id: projectId,
      title: 'follow-up',
      status: 'ready',
      created_by: `run:${filer.id}`,
    } as never);
    const taker = run('dev');
    svc.act(fresh(filed), 'start', as(taker));
    for (const call of [
      () => svc.handoff(fresh(filed), 'filer notes', as(filer)),
      () => svc.act(fresh(filed), 'review', as(filer)),
      () => svc.act(fresh(filed), 'start', as(filer)),
    ]) {
      const err = refusal(call);
      expect(err?.code).toBe('taken_by_run');
      expect(err?.details).toMatchObject({ run_id: taker.id });
    }
    expect(fresh(filed).handoff ?? '').not.toContain('filer notes');
    // A ready task a queued run was started for is held too.
    const queuedFor = db.repos.tasks.create({
      project_id: projectId,
      title: 'queued',
      status: 'ready',
      created_by: `run:${filer.id}`,
    } as never);
    const queued = run('dev', 'queued', [queuedFor.id]);
    expect(refusal(() => svc.act(fresh(queuedFor), 'start', as(filer)))?.details).toMatchObject({ run_id: queued.id });
    // Once the taker let it go (it ended), the filer may finish it again.
    db.repos.runs.update(taker.id, { status: 'done' } as never);
    expect(refusal(() => svc.handoff(fresh(filed), 'filer notes', as(filer)))).toBeNull();
    expect(svc.act(fresh(filed), 'review', as(filer)).status).toBe('review');
  });

  it('a ready task a run was started for is offered to no other run until it begins; a steered-off run does not lock it', () => {
    const t = task('dispatched');
    const spare = task('spare');
    const queued = run('dev', 'queued', [t.id]);
    const b = run('dev');
    expect(svc.next(projectId, 'dev', { runId: b.id }).task?.id).toBe(spare.id);
    expect(svc.next(projectId, 'dev', { explain: true }).task?.id).toBe(spare.id);
    expect(refusal(() => svc.act(fresh(t), 'start', as(b)))?.details).toMatchObject({ run_id: queued.id });
    // The queued run starts it itself.
    db.repos.runs.update(queued.id, { status: 'running' } as never);
    expect(svc.act(fresh(t), 'start', as(db.repos.runs.get(queued.id) as Run)).status).toBe('in_progress');

    // A running run that still lists a rejected (ready) task was steered off it: another run may take it.
    const rejected = task('rejected');
    const previous = run('dev', 'running', [rejected.id]);
    const c = run('dev');
    expect(svc.act(fresh(rejected), 'start', as(c)).status).toBe('in_progress');
    expect(svc.next(projectId, 'dev', { runId: previous.id }).task?.id).not.toBe(rejected.id);
    expect(refusal(() => svc.act(fresh(rejected), 'start', as(previous)))?.details).toMatchObject({ run_id: c.id });
  });
});

describe('historical task links (VM-2021)', () => {
  it('only the reworker may start, hand off, release or review, even when it is the oldest run', () => {
    const t = task('rework');
    const next = run('dev');
    const old = run('dev');
    svc.act(t, 'start', as(old));
    svc.act(fresh(t), 'review', as(old));
    const x = run('test');
    svc.act(fresh(t), 'reject', as(x), 'missing acceptance');
    svc.act(fresh(t), 'start', as(next));
    expect(db.repos.runs.get(old.id)?.task_ids).toContain(t.id);
    expect(svc.next(projectId, 'dev', { runId: old.id }).task).toBeNull();
    for (const call of [
      () => svc.act(fresh(t), 'start', as(old)),
      () => svc.act(fresh(t), 'review', as(old)),
      () => svc.handoff(fresh(t), 'old branch', as(old)),
    ])
      expect(refusal(call)).toMatchObject({ statusCode: 409, code: 'taken_by_run', details: { run_id: next.id } });
    for (const r of [x, old]) expect(refusal(() => svc.act(fresh(t), 'release', as(r), 'stale'))?.statusCode).toBe(403);
    expect(fresh(t).status).toBe('in_progress');
    expect(fresh(t).handoff).not.toContain('old branch');
    expect(svc.act(fresh(t), 'review', as(next)).status).toBe('review');
  });

  it('owner release keeps the history without handing the task straight back', () => {
    const t = task('release');
    const old = run('dev');
    svc.act(t, 'start', as(old));
    svc.act(fresh(t), 'release', { kind: 'owner', actor: 'owner' }, 'reassign');
    expect(db.repos.runs.get(old.id)?.task_ids).toContain(t.id);
    expect(svc.next(projectId, 'dev', { runId: old.id }).task).toBeNull();
    expect(svc.next(projectId, 'dev', { runId: run('dev').id }).task?.id).toBe(t.id);
  });

  it('an old test session neither receives nor reserves rework outside its checkout', () => {
    db.repos.projects.update(projectId, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
    const t = task('test again', 'review');
    const x = run('test');
    expect(svc.next(projectId, 'test', { runId: x.id }).task?.id).toBe(t.id);
    svc.act(fresh(t), 'reject', as(x), 'missing acceptance');
    const dev = run('dev');
    svc.act(fresh(t), 'start', as(dev));
    svc.act(fresh(t), 'review', as(dev));
    db.repos.runs.update(dev.id, { status: 'succeeded', ended_at: new Date(db.clock!()).toISOString() });
    for (const action of ['verify', 'reject'] as const) {
      expect(refusal(() => svc.act(fresh(t), action, as(x), 'stale'))?.details).toMatchObject({
        reason: 'not_in_checkout',
      });
      expect(svc.next(projectId, 'test', { runId: x.id }).task).toBeNull();
    }
    expect(svc.next(projectId, 'test', { runId: run('test').id }).task?.id).toBe(t.id);
  });
});

it('a historical test listing does not hold up lost dev work (VM-2021)', () => {
  const t = task('rework', 'in_progress');
  run('test', 'running', [t.id]);
  const lost = run('dev', 'lost', [t.id]);
  expect(releaseRunTasks({ repos: db.repos }, lost, 'lost').map((r) => r.id)).toEqual([t.id]);
  expect(reconcileOrphanTasks({ repos: db.repos })).toEqual([]);
});
