// One inbox item per cause (VM-1806, found by the bug hunt 2026-12-13): while a setup-failure hold is active, a
// further setup failure (a manual run the owner starts to check the fix, which fails the same way) is covered by the
// hold, so the stall check does not open a second `blocked` item for the same runs; and runs a setup hold reported do
// not count towards a stall after the owner's Resume.
// Wiring as in packages/master/src/app.ts afterEnd: recordProgress, then
//   if (!setupHold?.check(run).held) stallMonitor?.check(run);
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { TaskService } from '../tasks/index.js';
import { SetupHoldMonitor } from './setup-hold.js';
import { StallMonitor } from './stall.js';

let mdb: MasterDatabase;
let inbox: InboxService;
let setupHold: SetupHoldMonitor;
let stall: StallMonitor;
let project: Project;

const ERR = 'workspace: remote transport file is not allowed on this node';

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  inbox = new InboxService({ db: mdb, tasks, events });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  const createItem = (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' });
  setupHold = new SetupHoldMonitor({ repos: mdb.repos, events, createItem });
  stall = new StallMonitor({ repos: mdb.repos, events, createItem });
});
afterEach(() => mdb.close());

function setupFailure(): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  const ended = mdb.repos.runs.update(run.id, {
    status: 'failed',
    reason: ERR,
    ended_at: new Date().toISOString(),
  } as never) as Run;
  // app.ts afterEnd
  stall.recordProgress(ended);
  if (!setupHold.check(ended).held) stall.check(ended);
  return ended;
}

const blocked = () =>
  mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked' && i.status === 'open');

describe('setup hold + stall (inbox2)', () => {
  it('a setup failure during an active setup hold opens no second (stall) item, and Resume resumes', () => {
    setupFailure();
    setupFailure(); // → setup hold, one item
    expect(setupHold.heldBy(project)).not.toBeNull();
    expect(blocked()).toHaveLength(1);

    setupFailure(); // the owner's manual run, same error, while held
    // One inbox item per cause (app.ts comment; SPEC §6.4): the hold already covers these runs.
    expect(blocked().map((i) => i.title)).toEqual(['Loop: runs fail before the agent starts']);

    // The owner fixes it and answers Resume on the setup hold: the loop may run again.
    const hold = blocked().find((i) => i.title.includes('fail before the agent starts'))!;
    inbox.answer(hold, { option: 'resume' }, { kind: 'owner', actor: 'owner' });
    expect(setupHold.heldBy(project)).toBeNull();
    expect(stall.cooldownUntil(project)).toBeNull();
  });

  it('after Resume on a setup hold, the next identical setup failure does not open a stall item for the held runs', () => {
    setupFailure();
    setupFailure(); // → setup hold
    const hold = blocked()[0]!;
    inbox.answer(hold, { option: 'resume' }, { kind: 'owner', actor: 'owner' });
    expect(setupHold.heldBy(project)).toBeNull();

    setupFailure(); // the fix did not work: one more failure after the resume
    // Counting restarts after the hold (setup-hold.ts: "Runs before the last hold do not count again"): one failure
    // is no new cause yet, and the two held runs were reported already: no stall pause either.
    expect(blocked().map((i) => i.title)).toEqual([]);
    expect(stall.cooldownUntil(project)).toBeNull();
  });
});
