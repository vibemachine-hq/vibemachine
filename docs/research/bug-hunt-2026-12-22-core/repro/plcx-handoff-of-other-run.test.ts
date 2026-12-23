// VM-2222 (core bug hunt, plcx): with parallel dev runs, the automatic handoff of a killed run is not written when
// another run ended meanwhile. That other run had edited the task (it filed it), so it gets an automatic handoff in the
// name of a run that never worked on it, and enforceHandoffs then takes this text for the handoff of the run that did.
// Expected: SPEC §12 / summary.ts (tasks 54, VM-170): "a handoff on each task it touched and left unfinished without
// writing one": reason, branch and commits of the run that had the task.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { MemoryService } from '../../../../packages/master/src/memory/service.js';
import { RunSummaries } from '../../../../packages/master/src/runs/summary.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let summaries: RunSummaries;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  summaries = new RunSummaries({
    repos: mdb.repos,
    memory: new MemoryService({ db: mdb, events }),
    tasks,
    transcriptTail: () => [],
  });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

const devRun = (mode: 'dev' | 'test' = 'dev') => {
  const run = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { status: 'running', started_at: run.created_at } as never) as Run;
};
const as = (run: Run): TaskActor =>
  ({ kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode }) as TaskActor;
const end = (run: Run, patch: object) =>
  summaries.afterRun(mdb.repos.runs.update(run.id, { ended_at: new Date().toISOString(), ...patch } as never) as Run);

/** A files a task and edits it; B, already running beside it, takes it. A may end while B works; then B is killed. */
function handoffAfterKill(otherEndsFirst: boolean) {
  const a = devRun();
  const b = devRun();
  const filed = tasks.create(projectId, { title: 'Export invoices as PDF', status: 'ready' } as never, as(a));
  tasks.update(filed, { labels: ['export'] } as never, as(a));
  tasks.act(mdb.repos.tasks.get(filed.id)!, 'start', as(b));
  if (otherEndsFirst) end(a, { status: 'succeeded', reason: 'done' });
  end(b, {
    status: 'failed',
    reason: 'killed for memory',
    branches: { workspace: `vibem/run-${b.id}` },
    commits: [{ repo: 'workspace', sha: 'abcdef1234', message: `feat: half of the export (${filed.key})` }],
  });
  const handoff = mdb.repos.tasks.get(filed.id)!.handoff ?? '';
  return { namesOtherRun: handoff.includes(a.id), namesKilledRun: handoff.includes(b.id), commit: handoff.includes('abcdef12') };
}
const EXPECTED = { namesOtherRun: false, namesKilledRun: true, commit: true };

it('control: the run that worked on the task is killed while the other one still runs', () => {
  expect(handoffAfterKill(false)).toEqual(EXPECTED);
});

it('the other run ended before: the killed run still leaves its handoff', () => {
  expect(handoffAfterKill(true)).toEqual(EXPECTED);
});

// The everyday case with test runs beside dev runs: a check fails, the next dev run takes the task at once, the test run
// goes on with other tasks and ends. (Seen live: six times in twelve days.)
it('a test run that sent the task back ends while the next dev run works on it: no handoff in its name', () => {
  const first = devRun();
  const task = tasks.create(projectId, { title: 'Export invoices as PDF', status: 'ready' } as never, as(first));
  const act = (what: string, run: Run, note?: string) =>
    tasks.act(mdb.repos.tasks.get(task.id)!, what as never, as(run), note);
  act('start', first);
  act('review', first);
  end(first, { status: 'succeeded', reason: 'done' });
  const test = devRun('test');
  act('reject', test, 'the total is wrong');
  const second = devRun();
  act('start', second);
  end(test, { status: 'succeeded', reason: 'agent finished' });
  const now = mdb.repos.tasks.get(task.id)!;
  expect({ status: now.status, handoff: now.handoff }).toEqual({
    status: 'in_progress',
    handoff: 'Rejected (attempt 1): the total is wrong',
  });
});
