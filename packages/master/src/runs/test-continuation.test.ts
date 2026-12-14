// Test runs verify the whole review queue (task VM-511): a test run that writes its summary while `vibem next` would
// still give it a task, time is left and max_tasks is not reached gets one continuation nudge.
import { DEFAULT_CONFIG, TEST_RUN_MAX_TASKS, type Run, type Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { CONTINUE_NUDGE_EVENT, settledByRun, testContinuation } from './test-continuation.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let events: EventBus;
let projectId: string;
const started = '2026-11-24T10:00:00.000Z';
const minutes = (m: number) => Date.parse(started) + m * 60_000;

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

function testRun(extra: Partial<Run> = {}): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'test',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(r.id, { started_at: started, status: 'running', ...extra } as never) as Run;
}
const inReview = (title: string): Task =>
  mdb.repos.tasks.create({ project_id: projectId, title, status: 'review' } as never) as Task;
const as = (run: Run): TaskActor => ({ kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'test' });
const deps = () => ({ repos: mdb.repos, tasks, events });
const nudges = (run: Run) =>
  mdb.repos.events.list({ project_id: projectId, type: CONTINUE_NUDGE_EVENT, run_id: run.id });

describe('test run continuation nudge (task VM-511)', () => {
  it('a test run ending while review tasks wait and time is left gets exactly one nudge', () => {
    const [a] = [inReview('A'), inReview('B'), inReview('C')];
    const run = testRun();
    tasks.act(a!, 'verify', as(run), 'checked A');
    expect(settledByRun(mdb.repos, mdb.repos.runs.get(run.id) as Run)).toBe(1);

    const nudge = testContinuation(deps(), run, minutes(10));
    expect(nudge).toMatchObject({ waiting: 2 });
    expect(nudge!.message).toContain('2 tasks still wait in review');
    expect(nudge!.message).toContain('`vibem next`');
    expect(nudges(run)).toHaveLength(1);
    expect(nudges(run)[0]!.data).toMatchObject({
      waiting: 2,
      settled: 1,
      max_tasks: TEST_RUN_MAX_TASKS,
    });

    // Once per run: a second summary ends the run.
    expect(testContinuation(deps(), run, minutes(20))).toBeNull();
    expect(nudges(run)).toHaveLength(1);
  });

  it('no nudge when nothing waits, near the deadline, at max_tasks, for other modes or ended runs', () => {
    // Nothing waits.
    expect(testContinuation(deps(), testRun(), minutes(10))).toBeNull();

    const a = inReview('A');
    inReview('B');
    // Too late: test runs take no new task with fewer than min_minutes_for_new_task left.
    const late = testRun();
    const limit = DEFAULT_CONFIG.modes.test.max_run_minutes;
    expect(testContinuation(deps(), late, minutes(limit - 1))).toBeNull();
    // Dev runs and ended test runs are not nudged.
    expect(testContinuation(deps(), testRun({ mode: 'dev' } as Partial<Run>), minutes(10))).toBeNull();
    expect(testContinuation(deps(), testRun({ status: 'succeeded' }), minutes(10))).toBeNull();

    // TEST_RUN_MAX_TASKS settled (cycle.size before VM-1786, prompt_builder.test.max_tasks before VM-1606).
    const more = Array.from({ length: TEST_RUN_MAX_TASKS - 1 }, (_, i) => inReview(`M${i}`));
    // Started after they reached review: their work is in its checkout (VM-1962).
    const capped = testRun();
    for (const t of [a, ...more]) tasks.act(t, 'verify', as(capped), 'ok');
    expect(tasks.testBacklog(projectId, capped.id)).toBeGreaterThan(0);
    expect(testContinuation(deps(), capped, minutes(10))).toBeNull();
    expect(nudges(capped)).toHaveLength(0);
  });

  it('testBacklog counts without claiming, and skips tasks other test sessions hold', () => {
    inReview('A');
    inReview('B');
    const run = testRun();
    expect(tasks.testBacklog(projectId, run.id)).toBe(2);
    // Counting claims nothing: next still gives the first task.
    expect(tasks.next(projectId, 'test', { runId: run.id }).task?.title).toBe('A');
  });
});
