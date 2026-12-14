// Task cost (VM-1748): GET /projects/:id/task-costs splits each work run's cost equally among its tasks like the
// efficiency's cost per finished task, marks tasks past `budget.task_cost_outlier` × their size's median, and a work
// run's end raises one owner notice per outlier task, never a second.
import type { JsonObject, Run, TaskCosts, UsageEfficiency } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
import { isOutlier, sizeMedians, taskCostNoticeKey } from '../src/usage/task-costs.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let bus: EventBus;
let owner: string;
const NOW = Date.parse('2026-11-25T12:00:00Z');
const IN = '2026-11-25T11:10:00.000Z';

beforeAll(async () => {
  db = memoryDb(Date.parse('2026-11-25T06:00:00Z'));
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  bus = new EventBus({ repos: db.repos, transaction: db.transaction });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    events: bus,
    now: () => NOW,
  });
});
afterAll(async () => {
  await app.close();
  db.close();
});

const get = async <T>(url: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
};

/** A project with 5 done M tasks ($1 each, one through a 2-task run), a $4.5 M task in progress and 2 done S tasks. */
function fixture(slug: string) {
  const r = db.repos;
  const project = r.projects.create({ slug, name: slug });
  const task = (title: string, size: 'S' | 'M', status: 'done' | 'in_progress' = 'done') =>
    r.tasks.create({ project_id: project.id, title, type: 'feature', size, status } as never);
  const run = (mode: 'dev' | 'test' | 'chat', task_ids: string[], cost: number) => {
    const created = r.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'sonnet',
      effort: 'low',
      status: 'succeeded',
      task_ids,
    });
    r.usage.add({
      at: IN,
      run_id: created.id,
      project_id: project.id,
      provider: 'claude',
      model: 'sonnet',
      input: 100,
      output: 10,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: cost,
      unpriced: 0,
    });
    return created;
  };
  const done = [1, 2, 3, 4, 5].map((i) => task(`m${i}`, 'M'));
  for (const t of done.slice(0, 3)) run('dev', [t.id], 1);
  run('dev', [done[3]!.id, done[4]!.id], 2);
  const costly = task('costly', 'M', 'in_progress');
  r.tasks.update(costly.id, { attempts: 1 });
  const first = run('dev', [costly.id], 2.5);
  const second = run('test', [costly.id], 2);
  // A chat on the task is a session, not work: it costs the task nothing.
  run('chat', [costly.id], 50);
  const small = [task('s1', 'S'), task('s2', 'S')];
  run('dev', [small[0]!.id], 9);
  run('dev', [small[1]!.id], 1);
  return { project, done, costly, small, first, second };
}

const ended = (run: Run) =>
  bus.publish({
    type: 'run.ended',
    project_id: run.project_id,
    actor: 'system',
    run_id: run.id,
    data: { run: { ...run, status: 'succeeded' } } as unknown as JsonObject,
  });

const notices = (projectId: string, taskId: string) =>
  db.repos.inbox
    .list({ project_id: projectId, type: 'notice' })
    .filter((i) => i.dedup_key === taskCostNoticeKey(taskId));

describe('task costs (VM-1748)', () => {
  it('splits each work run among its tasks, gives the medians per size and marks the outlier', async () => {
    const { costly, done, small } = fixture('costs');
    const c = await get<TaskCosts>('/projects/costs/task-costs');
    expect(c.factor).toBe(3);
    // Five done M tasks with $1 each; two S tasks are too few for a median.
    expect(c.median_usd).toEqual({ S: null, M: 1, L: null });
    const by = new Map(c.items.map((i) => [i.task_id, i]));
    expect(by.get(costly.id)).toMatchObject({ cost_usd: 4.5, runs: 2, attempts: 1, size: 'M', outlier: true });
    expect(by.get(done[4]!.id)).toMatchObject({ cost_usd: 1, runs: 1, outlier: false });
    expect(by.get(small[0]!.id)).toMatchObject({ cost_usd: 9, outlier: false });
    // Most expensive first.
    expect(c.items[0]!.task_id).toBe(small[0]!.id);
  });

  it('matches the cost per finished task of usage efficiency', async () => {
    const { project, done, small } = fixture('match');
    const c = await get<TaskCosts>('/projects/match/task-costs');
    const e = await get<UsageEfficiency>(`/usage/efficiency?project=${project.slug}&since=7d`);
    const finished = c.items.filter((i) => [...done, ...small].some((t) => t.id === i.task_id));
    expect(e.finished_tasks.count).toBe(finished.length);
    expect(e.finished_tasks.total_usd).toBeCloseTo(
      finished.reduce((a, i) => a + i.cost_usd, 0),
      6,
    );
  });

  it('a work run that ends raises one notice per outlier task, never a second (also once answered)', async () => {
    const { project, costly, first, second, done } = fixture('notify');
    ended(first);
    const [item, ...more] = notices(project.id, costly.id);
    expect(more).toEqual([]);
    expect(item).toMatchObject({ type: 'notice', urgency: 'low', blocking: false, task_ids: [costly.id] });
    expect(item!.title).toContain('4.5× the median of size M tasks');
    ended(second);
    expect(notices(project.id, costly.id)).toHaveLength(1);
    db.repos.inbox.update(item!.id, { status: 'answered', answer: { option: 'ok', text: null } } as never);
    ended(second);
    expect(db.repos.inbox.byDedupKey(taskCostNoticeKey(costly.id))?.id).toBe(item!.id);
    // Tasks within the rule get none.
    expect(notices(project.id, done[0]!.id)).toEqual([]);
  });

  it('the rule follows the project factor; null turns it off', async () => {
    const { project, costly, first } = fixture('off');
    db.repos.projects.update(project.id, { config_overrides: { budget: { task_cost_outlier: null } } } as never);
    ended(first);
    expect(notices(project.id, costly.id)).toEqual([]);
    const c = await get<TaskCosts>('/projects/off/task-costs');
    expect(c.factor).toBeNull();
    expect(c.items.some((i) => i.outlier)).toBe(false);
    db.repos.projects.update(project.id, { config_overrides: { budget: { task_cost_outlier: 5 } } } as never);
    ended(first);
    expect(notices(project.id, costly.id)).toEqual([]);
    db.repos.projects.update(project.id, { config_overrides: { budget: { task_cost_outlier: 4 } } } as never);
    ended(first);
    expect(notices(project.id, costly.id)).toHaveLength(1);
  });
});

describe('outlier rule', () => {
  it('needs 5 done tasks with a cost per size and a cost above factor × median', () => {
    const rows = (n: number, size: 'S' | 'M' | 'L', cost = 1) =>
      Array.from({ length: n }, () => ({ size, status: 'done' as const, cost_usd: cost }));
    expect(sizeMedians([...rows(4, 'S'), ...rows(5, 'L', 2), ...rows(3, 'M', 0)])).toEqual({ S: null, M: null, L: 2 });
    expect(isOutlier(6, 2, 3)).toBe(false);
    expect(isOutlier(6.01, 2, 3)).toBe(true);
    expect(isOutlier(100, null, 3)).toBe(false);
    expect(isOutlier(100, 2, null)).toBe(false);
  });
});
