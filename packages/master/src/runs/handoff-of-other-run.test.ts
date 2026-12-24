// VM-2490 (found by bug hunt VM-2222): with parallel runs, a run that had only edited a task got an automatic handoff on
// it while another run worked on it, and that text then counted as the handoff of the run that did the work.
// Expected (SPEC §12, tasks 54, VM-170): reason, branch and commits of the run that left the task.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { MemoryService } from '../memory/service.js';
import { RunSummaries } from './summary.js';
import { releaseRunTasks } from '../tasks/release.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let summaries: RunSummaries;
let events: EventBus;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
  return {
    namesOtherRun: handoff.includes(a.id),
    namesKilledRun: handoff.includes(b.id),
    commit: handoff.includes('abcdef12'),
  };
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

/** B works on a task and is killed; `between` runs while it works, `after` once its task is back to ready. */
function killed(between: (taskId: string, b: Run) => void, after: (taskId: string) => void = () => undefined) {
  const a = devRun();
  const filed = tasks.create(projectId, { title: 'Export invoices as PDF', status: 'ready' } as never, as(a));
  const b = devRun();
  tasks.act(filed, 'start', as(b));
  between(filed.id, b);
  const ended = mdb.repos.runs.update(b.id, { status: 'failed', reason: 'oom: killed' } as never) as Run;
  releaseRunTasks({ repos: mdb.repos, events }, ended, 'oom: killed');
  after(filed.id);
  end(ended, {});
  return {
    b,
    text: () => mdb.repos.tasks.get(filed.id)!.handoff ?? '',
    again: () => summaries.afterRun(ended).handoffs,
  };
}

it('the killed run hands over although its OOM retry already holds the task, and only once', () => {
  const { b, text, again } = killed(
    () => undefined,
    (id) => mdb.repos.runs.update(devRun().id, { status: 'queued', task_ids: [id] } as never),
  );
  expect(text()).toMatch(new RegExp(`^Run ${b.id} \\(dev\\) ended failed`));
  expect(again()).toEqual([]);
});

it("a note of the master does not count as the killed run's handoff, the run's own and the owner's do", () => {
  const write = (text: string, who: (b: Run) => TaskActor) => (id: string, b: Run) =>
    void tasks.handoff(mdb.repos.tasks.get(id)!, text, who(b));
  const ci = killed(write('CI failed on main', () => ({ kind: 'controller', actor: 'system' })));
  expect(ci.text()).toContain(`Run ${ci.b.id} (dev) ended failed`);
  expect(ci.text()).toContain('CI failed on main');
  for (const who of [as, () => ({ kind: 'owner', actor: 'owner' }) as TaskActor]) {
    const own = killed(write('Half done: parser left.', who));
    expect(own.text()).toContain('Half done: parser left.');
    expect(own.text()).not.toContain('without a handoff');
  }
});
