// Workshop sleep (SPEC §17.34, task 441): idle workshops go dormant, the next run wakes them, TTL archives them.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { wakeWorkshop, WorkshopSleep } from './workshop.js';

const DAY = 24 * 3600_000;
let mdb: MasterDatabase;
let bus: EventBus;
let now: number;
let stopped: string[];
let archived: string[];
let sleep: WorkshopSleep;

beforeEach(() => {
  mdb = memoryDb();
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  now = Date.parse('2026-11-24T10:00:00Z') + 30 * DAY;
  stopped = [];
  archived = [];
  sleep = new WorkshopSleep({
    repos: mdb.repos,
    stopRun: (run) => {
      stopped.push(run.id);
      mdb.repos.runs.update(run.id, { status: 'stopped' } as never);
      return Promise.resolve();
    },
    archive: (project) => {
      archived.push(project.slug);
      return mdb.repos.projects.update(project.id, { status: 'archived' });
    },
    events: bus,
    now: () => now,
  });
});
afterEach(() => mdb.close());

/** Projects are created at the test DB clock (2026-11-24), "now" is 30 days later. */
function project(slug: string, kind: Project['kind']): Project {
  return mdb.repos.projects.create({ slug, name: slug, kind });
}
/** A chat run started `daysAgo` days before now. */
function run(p: Project, status: Run['status'], daysAgo: number): Run {
  const r = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'chat',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never);
  return mdb.repos.runs.update(r.id, {
    status,
    started_at: new Date(now - daysAgo * DAY).toISOString(),
  } as never) as Run;
}
const types = () => mdb.repos.events.list({ order: 'asc' }).map((e) => e.type);

describe('workshop sleep (task 441)', () => {
  it('a workshop idle for sleep_after_days goes dormant (idle sessions ended); recent ones and products stay awake', async () => {
    const old = project('old-tv', 'workshop');
    const idle = run(old, 'idle', 20);
    const fresh = project('tablet', 'workshop');
    run(fresh, 'stopped', 3);
    const busy = project('busy', 'workshop');
    run(busy, 'running', 20);
    project('product', 'product');
    const res = await sleep.sweep();
    expect(res).toEqual({ slept: ['old-tv'], archived: [] });
    expect(stopped).toEqual([idle.id]);
    expect(mdb.repos.projects.get(old.id)!.dormant_since).toBe(new Date(now).toISOString());
    expect(mdb.repos.projects.get(fresh.id)!.dormant_since).toBeNull();
    expect(types()).toContain('project.dormant');
    // Already dormant: not again.
    expect(await sleep.sweep()).toEqual({ slept: [], archived: [] });
  });

  it('recent activity (an event) keeps it awake; sleep_after_days null never sleeps', async () => {
    const p = project('ws', 'workshop');
    // Time stamps come from the test DB's fake clock (2026-11-24), never the real one: `now = Date.now()` here made the
    // test fail from 2026-12-08 on, 14 days after that clock (VM-1326). The event is dated 10 days ago, now is 30 days
    // after the project's creation: only the event keeps it awake.
    bus.publish({ type: 'memory.created', project_id: p.id, actor: 'owner', summary: 'note' });
    mdb.sqlite
      .prepare('UPDATE events SET ts = ? WHERE project_id = ?')
      .run(new Date(now - 10 * DAY).toISOString(), p.id);
    expect((await sleep.sweep()).slept).toEqual([]);
    now += 5 * DAY;
    mdb.repos.projects.update(p.id, { config_overrides: { workshop: { sleep_after_days: null } } } as never);
    expect((await sleep.sweep()).slept).toEqual([]);
    mdb.repos.projects.update(p.id, { config_overrides: {} } as never);
    expect((await sleep.sweep()).slept).toEqual(['ws']);
  });

  it('the next run wakes it; archive_after_days archives a long-dormant one', async () => {
    const p = project('ws', 'workshop');
    await sleep.sweep();
    const dormant = mdb.repos.projects.get(p.id)!;
    expect(dormant.dormant_since).not.toBeNull();
    const woke = wakeWorkshop(mdb.repos, bus, dormant, 'owner');
    expect(woke.dormant_since).toBeNull();
    expect(types().at(-1)).toBe('project.woke');

    mdb.repos.config.put({ workshop: { archive_after_days: 30 } });
    now += 15 * DAY;
    expect((await sleep.sweep()).slept).toEqual(['ws']);
    now += 29 * DAY;
    expect((await sleep.sweep()).archived).toEqual([]);
    now += 2 * DAY;
    expect((await sleep.sweep()).archived).toEqual(['ws']);
    expect(archived).toEqual(['ws']);
  });
});
