// The board's loads (VM-3078): open and newest closed tasks without long texts, then only what changed; the text search
// and a task's links cover closed tasks the first load leaves out.
import type { Task, TaskBoard, TaskLinked, TaskSearchResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NEWEST_CLOSED } from '../src/tasks/board.js';

const START = Date.parse('2026-12-01T00:00:00Z');
let clock = START;
let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let projectId: string;

beforeEach(async () => {
  clock = START;
  mdb = createMasterDatabase({ path: ':memory:', clock: () => clock, template: true });
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  projectId = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }).id;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    now: () => clock,
  } as Parameters<typeof buildApp>[0]);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'PATCH' | 'DELETE', url: string, body?: object, version?: number): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}`, ...(version === undefined ? {} : { 'if-match': String(version) }) },
    ...(body ? { payload: body } : {}),
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return (res.body ? res.json() : undefined) as T;
}
const board = (query = '') => call<TaskBoard>('GET', `/projects/alpha/task-board${query}`);
const later = (ms = 60_000) => (clock += ms);

function add(title: string, more: Partial<Task> = {}): Task {
  later(1000);
  const { status, ...input } = more;
  const t = mdb.repos.tasks.create({ project_id: projectId, title, ...input } as never);
  if (!status) return t;
  return mdb.repos.tasks.update(t.id, {
    status,
    ...(status === 'done' ? { done_at: new Date(clock).toISOString() } : {}),
  })!;
}
const closed = (n: number) => Array.from({ length: n }, (_, i) => add(`Old ${i}`, { status: 'done' }));
const keys = (b: { items: { key: string }[] }) => b.items.map((t) => t.key);

describe('GET /projects/:id/task-board', () => {
  it('gives a small project whole, without long texts', async () => {
    add('One', { description: 'long text', acceptance: ['a'], depends_on: [], labels: ['x'] });
    add('Two', { status: 'done' });
    const b = await board();
    expect(b).toMatchObject({ delta: false, complete: true, closed_since: null, deleted: [] });
    expect(b.counts).toEqual({ open: 1, done: 1, cancelled: 0 });
    expect(b.items[0]).toMatchObject({ key: 'ALP-1', title: 'One', labels: ['x'], untrusted: false });
    for (const field of ['description', 'acceptance', 'handoff', 'assumptions', 'pre_gate'])
      expect(b.items[0]).not.toHaveProperty(field);
  });

  it('leaves older closed tasks out, but not one an open task depends on; closed=all has every one', async () => {
    const old = closed(NEWEST_CLOSED + 20);
    const gone = add('Dropped', { status: 'cancelled' });
    const open = add('Open', { depends_on: [old[3]!.id] });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.counts).toEqual({ open: 1, done: NEWEST_CLOSED + 20, cancelled: 1 });
    // The newest 100 closed: the cancelled one and 99 done ones.
    expect(keys(b)).toEqual([old[3]!.key, ...old.slice(21).map((t) => t.key), gone.key, open.key]);
    expect(b.closed_since).toBe(old[21]!.done_at);
    const all = await board('?closed=all');
    expect(all).toMatchObject({ complete: true, closed_since: null, counts: b.counts });
    expect(all.items).toHaveLength(NEWEST_CLOSED + 22);
  });

  it('since: only the changed and deleted tasks, whatever their age', async () => {
    const old = closed(NEWEST_CLOSED + 20);
    const a = add('A');
    const b = add('B');
    later();
    const first = await board();
    later();
    expect(await board(`?since=${first.as_of}`)).toMatchObject({ delta: true, items: [], deleted: [], complete: null });

    await call('PATCH', `/tasks/${a.key}`, { title: 'A2', depends_on: [old[0]!.key] }, a.version);
    await call('PATCH', `/tasks/${old[5]!.key}`, { title: 'Old again' }, old[5]!.version);
    await call('DELETE', `/tasks/${b.key}`, undefined, b.version);
    const d = await board(`?since=${first.as_of}`);
    // The dependency the first load left out comes with the task that now waits for it.
    expect(d.items.map((t) => [t.key, t.title])).toEqual([
      [old[0]!.key, 'Old 0'],
      [old[5]!.key, 'Old again'],
      [a.key, 'A2'],
    ]);
    expect(d.deleted).toEqual([b.id]);
    expect(d.counts).toEqual({ open: 1, done: NEWEST_CLOSED + 20, cancelled: 0 });
  });

  it('answers in full when the changes cannot be told: a deleted milestone, a time before this master or ahead of it', async () => {
    const m = mdb.repos.milestones.create({ project_id: projectId, title: 'M' });
    add('A', { milestone_id: m.id });
    later();
    const { as_of } = await board();
    later();
    // What the milestone service does; its route is not part of this app.
    mdb.repos.milestones.delete(m.id);
    mdb.repos.events.append({ type: 'milestone.deleted', project_id: projectId, actor: 'owner' });
    const b = await board(`?since=${as_of}`);
    expect(b).toMatchObject({ delta: false, items: [{ milestone_id: null }] });
    later();
    expect(await board(`?since=${b.as_of}`)).toMatchObject({ delta: false });
    later();
    expect(await board(`?since=${new Date(clock - 1000).toISOString()}`)).toMatchObject({ delta: true });
    expect(await board(`?since=${new Date(START - 60_000).toISOString()}`)).toMatchObject({ delta: false });
    expect(await board(`?since=${new Date(clock + 60_000).toISOString()}`)).toMatchObject({ delta: false });
  });

  it('reads the changes and the newest closed tasks from their indexes', () => {
    const plan = (sql: string) => JSON.stringify(mdb.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
    expect(plan(`SELECT key FROM tasks WHERE project_id = 'x' AND updated_at >= '2026'`)).toContain(
      'tasks_project_updated_idx',
    );
    const newest = plan(
      `SELECT "key" FROM "tasks" WHERE ("tasks"."project_id" = 'x' AND status IN ('done', 'cancelled'))
       ORDER BY coalesce("tasks"."done_at", "tasks"."updated_at") DESC, "tasks"."seq" DESC LIMIT 100`,
    );
    expect(newest).toContain('tasks_project_closed_idx');
  });
});

it('GET /projects/:id/task-search finds key, title and description in any letter case, closed tasks too', async () => {
  const a = add('Fix the Parser', { status: 'done' });
  const b = add('Other', { description: 'Квартирна Бухгалтерія' });
  const find = async (q: string) =>
    (await call<TaskSearchResult>('GET', `/projects/alpha/task-search?q=${encodeURIComponent(q)}`)).ids;
  expect(await find('parser')).toEqual([a.id]);
  expect(await find(a.key.toLowerCase())).toEqual([a.id]);
  expect(await find('бухгалтерія')).toEqual([b.id]);
  expect(await find('100%_')).toEqual([]);
});

it('GET /tasks/:id/linked lists every task its page names, closed ones too', async () => {
  const parent = add('Parent', { status: 'done' });
  const dep = add('Dep', { status: 'done' });
  const t = add('Task', { parent_id: parent.id, depends_on: [dep.id] });
  const child = add('Child', { parent_id: t.id });
  const research = add('Research', { for_task_id: t.id });
  const next = add('Next', { depends_on: [t.id] });
  add('Unrelated');
  const { items } = await call<TaskLinked>('GET', `/tasks/${t.key}/linked`);
  expect(items.map((x) => x.key).sort()).toEqual([parent, dep, child, research, next].map((x) => x.key).sort());
});
