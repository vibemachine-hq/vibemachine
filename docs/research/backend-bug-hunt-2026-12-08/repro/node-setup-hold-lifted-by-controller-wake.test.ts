// VM-1223 bug hunt (node/run supervision: setup hold): the setup-failure hold (VM-49) is meant for the project's work loop
// (dev/test/merge runs failing before their agent starts). SetupHoldMonitor.heldBy() ends it when *any* run of the
// project has a started_at after the hold — and the project controller (or a chat) gets a new started_at every time it
// wakes from sleep (dispatch.onStatus). So the controller answering one owner message lifts the hold without any fix;
// the scheduler fails two more runs and opens another 'blocked' inbox item, again and again.
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { InboxService } from '../../../../packages/master/src/inbox/index.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { SetupHoldMonitor } from '../../../../packages/master/src/runs/setup-hold.js';

let mdb: MasterDatabase;
let inbox: InboxService;
let monitor: SetupHoldMonitor;
let project: Project;
const IMAGE = 'image: build of .vibemachine/Dockerfile failed: exit code 1';

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  inbox = new InboxService({ db: mdb, tasks, events });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  monitor = new SetupHoldMonitor({
    repos: mdb.repos,
    events,
    createItem: (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' }),
  });
});
afterEach(() => mdb.close());

function failSetup(): boolean {
  const run = mdb.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' } as never) as Run;
  const ended = mdb.repos.runs.update(run.id, { status: 'failed', reason: IMAGE, ended_at: new Date().toISOString() } as never) as Run;
  return monitor.check(ended).held;
}

it('a controller session waking up does not end the hold of the work loop', () => {
  failSetup();
  expect(failSetup()).toBe(true);
  expect(monitor.heldBy(project)).not.toBeNull();
  // The project controller wakes to answer the owner: the node reports it running (onStatus sets started_at).
  const ctl = mdb.repos.runs.create({ project_id: project.id, mode: 'controller', provider: 'claude', model: 'm', effort: 'low' } as never) as Run;
  mdb.repos.runs.update(ctl.id, { status: 'running', started_at: new Date(Date.now() + 60_000).toISOString() } as never);
  // Nothing was fixed: the work loop must stay held.
  expect(monitor.heldBy(project)).not.toBeNull();
  // ... otherwise the next two identical failures open a second blocked item.
  failSetup();
  failSetup();
  expect(mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked')).toHaveLength(1);
});
