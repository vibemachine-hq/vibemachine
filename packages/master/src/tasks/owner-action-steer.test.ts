// VM-2023 (found by VM-1993): the owner's or a controller's status ACTIONS on a task a running run holds (cancel, block, reopen —
// the board's buttons, `vibem task cancel|block|reopen`) do not steer the run, while the same move as a status edit
// (PATCH status) or a release does. The run keeps building a cancelled or reopened task (and keeps it in task_ids).
// Expected (SPEC §4 "Free edits by the owner and controllers", VM-344: "A run holding the task is never orphaned: a
// running one is steered off it …"; API.md task actions: a release by the owner steers the holders off it).
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { claimIds } from './claims.js';
import { TaskService, type TaskActor } from './index.js';
import { memoryDb } from '../../test/db.js';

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

describe('owner actions on a task a running run holds steer the run like a status edit (VM-2023)', () => {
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

  it("a cancel takes the task out of the running holder's claims and tells it to stop", () => {
    const texts: string[] = [];
    svc = new TaskService({ db, steerRun: (runId, text) => void (steered.push(runId), texts.push(text)) });
    const { t, run } = heldInProgress();
    svc.act(t, 'cancel', owner, 'not needed any more');
    expect(claimIds(db.repos.runs.get(run.id)!)).not.toContain(t.id);
    expect(texts[0]).toContain('Stop working on it');
  });

  it('a reopen withdraws the holder once', () => {
    const { t, run } = heldInProgress();
    svc.act(t, 'reopen', owner, 'start over');
    expect(db.repos.runs.get(run.id)!.stamps.withdrawn_task_ids).toEqual([t.id]);
  });

  it("the holder's own block does not steer it", () => {
    const { t, run } = heldInProgress();
    svc.act(t, 'block', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' }, 'waits for the owner');
    expect(steered).toEqual([]);
  });

  it('a move off review is not steered (its listers may be stale)', () => {
    const { t } = heldInProgress();
    db.repos.tasks.update(t.id, { status: 'review' } as never);
    svc.act(db.repos.tasks.get(t.id)!, 'cancel', owner, 'not needed any more');
    expect(steered).toEqual([]);
  });

  it('a queued holder loses the task without a steer', () => {
    const { t, run } = heldInProgress();
    db.repos.runs.update(run.id, { status: 'queued' } as never);
    svc.act(db.repos.tasks.get(t.id)!, 'cancel', owner, 'not needed any more');
    expect(steered).toEqual([]);
    expect(db.repos.runs.get(run.id)!.task_ids).not.toContain(t.id);
  });
});

describe('deleting a task a run holds (VM-2306)', () => {
  it('steers the running holder off it, without asking for a handoff', () => {
    const texts: string[] = [];
    svc = new TaskService({ db, steerRun: (runId, text) => void (steered.push(runId), texts.push(text)) });
    const { t, run } = heldInProgress();
    svc.delete(t, owner);
    expect(db.repos.tasks.get(t.id)).toBeUndefined();
    expect(steered).toEqual([run.id]);
    expect(texts[0]).toContain(`The owner deleted ${t.key}: Held`);
    expect(texts[0]).toContain('Stop working on it');
    expect(texts[0]).not.toContain('write its handoff');
    expect(claimIds(db.repos.runs.get(run.id)!)).toEqual([]);
  });

  it('takes it from a queued run without a steer', () => {
    const { t, run } = heldInProgress();
    db.repos.runs.update(run.id, { status: 'queued' } as never);
    db.repos.tasks.update(t.id, { status: 'ready' } as never);
    svc.delete(db.repos.tasks.get(t.id)!, owner);
    expect(steered).toEqual([]);
    expect(db.repos.runs.get(run.id)!.task_ids).toEqual([]);
  });

  it('does not steer the listers of a task in review', () => {
    const { t } = heldInProgress();
    db.repos.tasks.update(t.id, { status: 'review' } as never);
    svc.delete(db.repos.tasks.get(t.id)!, owner);
    expect(steered).toEqual([]);
  });
});
