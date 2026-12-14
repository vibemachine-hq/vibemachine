// VM-1792/VM-1793 (bug hunt 2026-12-13, inbox area): run follow-ups (`vibem followup --when merged:|deployed:|answered:`, VM-887)
// were never cancelled. FollowupService only ever settled 'fired' (status `cancelled` of the API was unreachable):
// 1. the owner cancels the follow-up's own backlog task → the trigger still fires later and, with --for controller,
//    the project controller is told "Do it now: … Then close <KEY>" for a cancelled task;
// 2. the trigger task is cancelled → the follow-up waits forever (its backlog task stays, swept every 5 min).
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FollowupService } from './followups.js';
import { TaskService, type TaskActor } from './service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let projectId: string;
let sent: string[];
let service: FollowupService;
const who: TaskActor = { kind: 'controller', actor: 'controller:test' };

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  sent = [];
  service = new FollowupService({
    db: mdb,
    tasks,
    events,
    sendController: (_project, text) => {
      sent.push(text);
      return Promise.resolve();
    },
  });
});
afterEach(() => {
  service.stop();
  mdb.close();
});

const base = () => mdb.repos.tasks.create({ project_id: projectId, title: 'Base', created_by: 'owner' });

it('a follow-up whose own task was cancelled does not fire nor tell the controller to do it', () => {
  const b = base();
  const { followup, task } = service.create(
    projectId,
    { title: 'Turn the flag on', when: `merged:${b.key}`, for: 'controller' },
    who,
  );
  // The owner drops the follow-up work.
  mdb.repos.tasks.update(task.id, { status: 'cancelled' });
  // Later the trigger task is done.
  mdb.repos.tasks.update(b.id, { status: 'done', done_at: new Date().toISOString() });
  service.check(projectId);
  expect(sent).toEqual([]);
  expect(mdb.repos.followups.get(followup.id)!.status).not.toBe('fired');
});

it('a follow-up whose trigger task was cancelled stops waiting', () => {
  const b = base();
  const { followup } = service.create(projectId, { title: 'After base', when: `merged:${b.key}` }, who);
  mdb.repos.tasks.update(b.id, { status: 'cancelled' });
  service.check(projectId);
  expect(mdb.repos.followups.get(followup.id)!.status).toBe('cancelled');
  // Its task stays in the backlog with a note saying why; the cancel is an event.
  const task = mdb.repos.tasks.get(followup.task_id)!;
  expect(task.status).toBe('backlog');
  expect(JSON.stringify(mdb.repos.tasks.get(task.id))).not.toContain('Follow-up fired');
  expect(mdb.repos.events.list({ type: 'followup.cancelled' }).map((e) => e.summary)).toEqual([
    `follow-up ${task.key} cancelled: ${b.key} was cancelled`,
  ]);
});

it('an answered: follow-up whose item is closed without an answer or gone is cancelled, not fired', () => {
  const open = () =>
    mdb.repos.inbox.create({ project_id: projectId, type: 'question', title: 'Q?', created_by: 'owner' } as never);
  const expired = open();
  const gone = open();
  const a = service.create(projectId, { title: 'After expired', when: `answered:${expired.id}` }, who);
  const g = service.create(projectId, { title: 'After gone', when: `answered:${gone.id}` }, who);
  mdb.repos.inbox.update(expired.id, { status: 'expired' } as never);
  mdb.repos.inbox.delete(gone.id);
  service.check(projectId);
  expect(mdb.repos.followups.get(a.followup.id)!.status).toBe('cancelled');
  expect(mdb.repos.tasks.get(a.task.id)!.status).toBe('backlog');
  expect(mdb.repos.followups.get(g.followup.id)!.status).toBe('cancelled');
  expect(mdb.repos.tasks.get(g.task.id)!.status).toBe('backlog');
});
