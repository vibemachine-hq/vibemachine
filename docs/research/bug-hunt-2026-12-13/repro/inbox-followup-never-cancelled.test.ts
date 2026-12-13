// Bug hunt 2026-12-13 (inbox area): run follow-ups (`vibem followup --when merged:|deployed:|answered:`, VM-887) are
// never cancelled. FollowupService only ever settles 'fired' (status `cancelled` of the API is unreachable):
// 1. the owner cancels the follow-up's own backlog task → the trigger still fires later and, with --for controller,
//    the project controller is told "Do it now: … Then close <KEY>" for a cancelled task;
// 2. the trigger task is cancelled → the follow-up waits forever (its backlog task stays, swept every 5 min).
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FollowupService } from '../../../../packages/master/src/tasks/followups.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
  expect(mdb.repos.followups.get(followup.id)!.status).not.toBe('waiting');
});
