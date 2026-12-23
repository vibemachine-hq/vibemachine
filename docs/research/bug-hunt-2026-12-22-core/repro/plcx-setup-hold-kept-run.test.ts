// VM-2222 (core bug hunt, plcx): the setup-failure hold ends when a dev run kept on a usage limit (VM-1677) resumes.
// The node reports it running with a new `started_at` (dispatch.onStatus), and SetupHoldMonitor.heldBy takes that for
// a run that got past setup after the fix. Its session was set up before the hold: nothing is fixed.
// Expected: the hold stays (setup-hold.ts: "a run of the project gets past setup (a manual run after the fix)"), as
// for a controller or chat that wakes up (VM-1300).
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { InboxService } from '../../../../packages/master/src/inbox/index.js';
import { SetupHoldMonitor } from '../../../../packages/master/src/runs/setup-hold.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const IMAGE = 'image: build of .vibemachine/Dockerfile failed: exit code 1';
/** After the hold: the test database's own clock runs behind the real one. */
const later = () => new Date().toISOString();
let mdb: MasterDatabase;
let monitor: SetupHoldMonitor;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb, events }), events });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  monitor = new SetupHoldMonitor({
    repos: mdb.repos,
    events,
    createItem: (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' }),
  });
});
afterEach(() => mdb.close());

const devRun = () =>
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
const failSetup = () =>
  monitor.check(
    mdb.repos.runs.update(devRun().id, { status: 'failed', reason: IMAGE, ended_at: later() } as never) as Run,
  ).held;
const blockedItems = () => mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked').length;

it('control: a new dev run that gets past setup ends the hold', () => {
  failSetup();
  expect(failSetup()).toBe(true);
  mdb.repos.runs.update(devRun().id, {
    status: 'running',
    started_at: later(),
    stamps: { first_started_at: later() },
  } as never);
  expect(monitor.heldBy(project)).toBeNull();
});

it('a dev run kept on a usage limit that resumes does not end the hold', () => {
  // Started before the hold and on its account's limit since; the runs started beside or after it fail in setup.
  const kept = devRun();
  mdb.repos.runs.update(kept.id, {
    status: 'idle',
    started_at: kept.created_at,
    stamps: { first_started_at: kept.created_at },
  } as never);
  failSetup();
  expect(failSetup()).toBe(true);
  expect(monitor.heldBy(project)).not.toBeNull();
  // The limit resets: the same session goes on. onStatus sets started_at and keeps first_started_at.
  mdb.repos.runs.update(kept.id, { status: 'running', started_at: later() } as never);
  const held = monitor.heldBy(project) !== null;
  // The loop starts again and fails twice more: a second item for the same problem.
  failSetup();
  failSetup();
  expect({ held, blocked: blockedItems() }).toEqual({ held: true, blocked: 1 });
});
