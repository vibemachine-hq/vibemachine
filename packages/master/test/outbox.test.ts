// Durable outbox (task 151, SPEC §17.3): state changes and their events commit in one SQLite transaction; live
// listeners only see committed events; durable consumers read the outbox with persisted cursors across restarts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { EventBus, OutboxDispatcher, type OutboxConsumer } from '../src/events/index.js';
import { TaskService } from '../src/tasks/index.js';

let dir: string;
let path: string;
const open: MasterDatabase[] = [];

function openDb(): MasterDatabase {
  const db = createMasterDatabase({ path });
  open.push(db);
  return db;
}
function stack(db: MasterDatabase) {
  const bus = new EventBus({ repos: db.repos, transaction: db.transaction });
  const tasks = new TaskService({ db, events: bus });
  return { bus, tasks };
}
const owner = { kind: 'owner', actor: 'owner' } as const;
const titleOf = (e: EventEnvelope) => (e.data as { task?: Task }).task?.title;
function recorder(name: string, extra: Partial<OutboxConsumer> = {}) {
  const seen: EventEnvelope[] = [];
  const consumer: OutboxConsumer = { name, from: 'start', handle: (e) => void seen.push(e), ...extra };
  return { consumer, seen };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-outbox-'));
  path = join(dir, 'master.db');
});
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('state and events commit together', () => {
  it('a rolled-back change leaves no event row and listeners never see it', () => {
    const db = openDb();
    const { bus } = stack(db);
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const live: EventEnvelope[] = [];
    bus.subscribe((e) => live.push(e));
    expect(() =>
      bus.atomic(() => {
        db.repos.tasks.create({ project_id: project.id, title: 'doomed' });
        bus.publish({ type: 'task.created', project_id: project.id, actor: 'owner', data: {} });
        throw new Error('crash before commit');
      }),
    ).toThrow('crash before commit');
    expect(db.repos.tasks.list(project.id)).toHaveLength(0);
    expect(db.repos.events.list({})).toHaveLength(0);
    expect(live).toHaveLength(0);
  });

  it('listeners get events only after the outermost commit; a failed nested level drops only its events', () => {
    const db = openDb();
    const { bus } = stack(db);
    const live: string[] = [];
    // Free-form types travel as `activity` with the stored row as data.
    bus.subscribe((e) => live.push(String((e.data as { data?: { n?: number } }).data?.n)));
    bus.atomic(() => {
      bus.publish({ type: 'activity.x', actor: 'owner', data: { n: 1 } });
      expect(() =>
        bus.atomic(() => {
          bus.publish({ type: 'activity.x', actor: 'owner', data: { n: 2 } });
          throw new Error('inner');
        }),
      ).toThrow('inner');
      bus.publish({ type: 'activity.x', actor: 'owner', data: { n: 3 } });
      expect(live).toEqual([]);
    });
    expect(live).toEqual(['1', '3']);
    expect(db.repos.events.list({ order: 'asc' }).map((r) => (r.data as { n: number }).n)).toEqual([1, 3]);
  });

  it('when the event cannot be written, the task change is rolled back too', () => {
    const db = openDb();
    const { tasks } = stack(db);
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const append = db.repos.events.append;
    db.repos.events.append = () => {
      throw new Error('disk full');
    };
    expect(() => tasks.create(project.id, { title: 'x' }, owner)).toThrow('disk full');
    db.repos.events.append = append;
    expect(db.repos.tasks.list(project.id)).toHaveLength(0);
    const t: Task = tasks.create(project.id, { title: 'y' }, owner);
    expect(db.repos.events.list({}).map((e) => e.type)).toEqual(['task.created']);
    expect(t.key).toBe('P-1'); // the key counter increment was rolled back with the task
  });

  it('a failing bulk op leaves neither its task nor its event behind', () => {
    const db = openDb();
    const { tasks } = stack(db);
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const res = tasks.bulk(
      [
        { op: 'create', project_id: project.id, ref: 'A', task: { title: 'a', depends_on: ['B'] } },
        { op: 'create', project_id: project.id, ref: 'B', task: { title: 'b', depends_on: ['A'] } },
        { op: 'create', project_id: project.id, task: { title: 'c' } },
      ],
      null,
      owner,
    );
    expect(res.results.map((r) => r.ok)).toEqual([false, false, true]);
    const created = db.repos.events.list({ type: 'task.created' });
    const deleted = db.repos.events.list({ type: 'task.deleted' });
    // Every task.created of a rolled-back task is matched by a task.deleted, and only c remains.
    expect(created.length - deleted.length).toBe(1);
    expect(db.repos.tasks.list(project.id).map((t) => t.title)).toEqual(['c']);
  });
});

describe('durable consumers', () => {
  it('an event committed while no dispatcher ran ("killed before fan-out") is delivered after restart', async () => {
    const db1 = openDb();
    const first = stack(db1);
    const project = db1.repos.projects.create({ slug: 'p', name: 'P' });
    // The consumer exists (cursor stored) but the process dies before the dispatcher handles the event.
    const d1 = new OutboxDispatcher({ repos: db1.repos, bus: first.bus });
    d1.register({ name: 'notify', handle: () => {} });
    first.tasks.create(project.id, { title: 'while down' }, owner);
    db1.close();
    open.splice(open.indexOf(db1), 1);

    const db2 = openDb();
    const second = stack(db2);
    const { consumer, seen } = recorder('notify');
    const d2 = new OutboxDispatcher({ repos: db2.repos, bus: second.bus });
    d2.register(consumer);
    d2.start();
    await d2.idle();
    expect(seen.map((e) => e.type)).toEqual(['task.created']);
    await d2.stop();
  });

  it('the cursor survives a restart: handled events are not delivered again', async () => {
    const db1 = openDb();
    const s1 = stack(db1);
    const project = db1.repos.projects.create({ slug: 'p', name: 'P' });
    const r1 = recorder('audit');
    const d1 = new OutboxDispatcher({ repos: db1.repos, bus: s1.bus });
    d1.register(r1.consumer);
    d1.start();
    s1.tasks.create(project.id, { title: 'one' }, owner);
    s1.tasks.create(project.id, { title: 'two' }, owner);
    await d1.idle();
    expect(r1.seen).toHaveLength(2);
    expect(d1.lag()).toEqual({ audit: 0 });
    await d1.stop();
    db1.close();
    open.splice(open.indexOf(db1), 1);

    const db2 = openDb();
    const s2 = stack(db2);
    const r2 = recorder('audit');
    const d2 = new OutboxDispatcher({ repos: db2.repos, bus: s2.bus });
    d2.register(r2.consumer);
    d2.start();
    s2.tasks.create(db2.repos.projects.getBySlug('p')!.id, { title: 'three' }, owner);
    await d2.idle();
    expect(r2.seen.map((e) => titleOf(e))).toEqual(['three']);
    await d2.stop();
  });

  it('a failing handler is retried without skipping; other consumers are not blocked', async () => {
    const db = openDb();
    const { bus, tasks } = stack(db);
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    let fail = 2;
    const flaky = recorder('webhook', {
      handle(e) {
        if (fail-- > 0) throw new Error('endpoint down');
        flaky.seen.push(e);
      },
    });
    const steady = recorder('audit');
    const errors: string[] = [];
    const d = new OutboxDispatcher({ repos: db.repos, bus, retryMs: 5, onError: (c) => errors.push(c) });
    d.register(flaky.consumer);
    d.register(steady.consumer);
    d.start();
    tasks.create(project.id, { title: 'a' }, owner);
    tasks.create(project.id, { title: 'b' }, owner);
    await d.idle();
    expect(steady.seen).toHaveLength(2);
    expect(d.lag().webhook).toBeGreaterThan(0);
    const deadline = Date.now() + 2000;
    while (flaky.seen.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(flaky.seen.map((e) => titleOf(e))).toEqual(['a', 'b']);
    expect(errors).toEqual(['webhook', 'webhook']);
    await d.stop();
  });

  it('a new consumer starts at the current end unless from=start; filters apply', async () => {
    const db = openDb();
    const { bus, tasks } = stack(db);
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    tasks.create(project.id, { title: 'old' }, owner);
    const fresh = recorder('fresh', { from: 'now' });
    const tasksOnly = recorder('tasks', { filter: { topics: ['task'] } });
    const d = new OutboxDispatcher({ repos: db.repos, bus });
    d.register(fresh.consumer);
    d.register(tasksOnly.consumer);
    d.start();
    bus.atomic(() => bus.publish({ type: 'project.updated', project_id: project.id, actor: 'owner' }));
    tasks.create(project.id, { title: 'new' }, owner);
    await d.idle();
    expect(fresh.seen.map((e) => e.type)).toEqual(['activity', 'task.created']);
    expect(tasksOnly.seen.map((e) => titleOf(e))).toEqual(['old', 'new']);
    await d.stop();
  });
});
