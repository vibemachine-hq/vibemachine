// The setup-failure hold stays when a dev run kept on a usage limit (VM-1677) resumes with a new `started_at`: its session
// was set up before the hold, so nothing is fixed (VM-2485, found by bug hunt VM-2222; controllers and chats: VM-1300).
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { SetupHoldMonitor } from './setup-hold.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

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
