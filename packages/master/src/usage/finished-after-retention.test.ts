/**
 * VM-2468 (found by VM-2222): `GET /usage/efficiency` takes a task's status changes from its stored versions (`taskTransitions`, a `lag`
 * over `entity_history`). The daily `gc` job deleted all task versions older than `history.retention_days.task` (90 by
 * default), so the oldest version left had no version before it and read as "changed to done". A task finished more
 * than 90 days ago whose priority or label is edited today counted as finished today.
 * Expected: SPEC §17.8.1: tasks that reached done in the period.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { gcRunner } from '../jobs/gc.js';
import { UsageInsights } from './insights.js';
import { UsageService } from './service.js';

const DAY = 86_400_000;
const START = Date.parse('2026-07-01T08:00:00Z');
let t = START;
let db: MasterDatabase;
beforeEach(() => {
  t = START;
  db = createMasterDatabase({ path: ':memory:', clock: () => (t += 1000), template: true });
});
afterEach(() => db.close());

/** A task finished on 1 July with a run of $7, edited 100 days later; the report covers the 7 days after the edit. */
async function finishedLastWeek(gc: boolean): Promise<{ done: number; count: number }> {
  const r = db.repos;
  const project = r.projects.create({ slug: 'demo', name: 'Demo' });
  const task = r.tasks.create({
    project_id: project.id,
    title: 'old',
    type: 'feature',
    status: 'in_progress',
  } as never);
  const run = r.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'sonnet',
    effort: 'low',
    status: 'succeeded',
    task_ids: [task.id],
  } as never);
  r.usage.add({
    at: new Date(t).toISOString(),
    run_id: run.id,
    project_id: project.id,
    provider: 'claude',
    model: 'sonnet',
    input: 1,
    output: 1,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    requests: 1,
    cost_usd: 7,
    unpriced: 0,
  });
  for (const status of ['review', 'verified', 'done'] as const) r.tasks.update(task.id, { status });
  t = START + 100 * DAY;
  r.tasks.update(task.id, { priority: 3 } as never);
  t += DAY;
  if (gc) {
    await gcRunner(
      r,
      () => t,
    )({
      progress: () => undefined,
      log: () => undefined,
      signal: new AbortController().signal,
    } as never);
  }
  const usage = new UsageService({ repos: r, now: () => t });
  const e = new UsageInsights({ repos: r, period: (q) => usage.period(q) }).efficiency({ since: '7d' } as never);
  return { done: e.throughput.reduce((n, d) => n + d.done, 0), count: e.finished_tasks.count };
}

it('control: an old finished task that is edited does not count while its versions are all kept', async () => {
  expect(await finishedLastWeek(false)).toEqual({ done: 0, count: 0 });
});
it('it does not count after the daily cleanup either', async () => {
  expect(await finishedLastWeek(true)).toEqual({ done: 0, count: 0 });
});

it('a task created before the retention window and finished in it counts, before and after the cleanup', async () => {
  const r = db.repos;
  const project = r.projects.create({ slug: 'demo', name: 'Demo' });
  const task = r.tasks.create({ project_id: project.id, title: 'slow', status: 'review' } as never);
  t = START + 100 * DAY;
  r.tasks.update(task.id, { status: 'done' });
  t += DAY;
  const done = () => {
    const usage = new UsageService({ repos: r, now: () => t });
    const e = new UsageInsights({ repos: r, period: (q) => usage.period(q) }).efficiency({ since: '7d' } as never);
    return e.finished_tasks.count;
  };
  expect(done()).toBe(1);
  r.history.purge('task', new Date(t - 90 * DAY).toISOString());
  expect(done()).toBe(1);
});
