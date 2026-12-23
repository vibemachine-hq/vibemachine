/**
 * Ticks of the schedules may overlap: app.ts starts one every 30 s, and a run start that waits for its node can take
 * longer. Each due schedule still fires once (SPEC §17.38), and one switched off, deleted or moved while the tick waited
 * does not fire (VM-2402, found by bug hunt VM-2222).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { ScheduleService, SCHEDULE_TICK_MS } from './service.js';
import { memoryDb } from '../../test/db.js';

const owner = { actor: 'owner', project: null };
let db: MasterDatabase;
let t: number;

beforeEach(() => {
  db = memoryDb();
  db.repos.config.put({ schedule: { timezone: 'UTC' } });
});
afterEach(() => db.close());

/** A nightly run start that waits for `started`, and a nightly task, both due at 03:00. */
function setup(slug = 'shop') {
  t = Date.parse('2026-11-27T10:00:00.000Z');
  const tasks: string[] = [];
  let started!: () => void;
  const slow = new Promise<void>((resolve) => (started = resolve));
  const service = new ScheduleService({
    repos: db.repos,
    now: () => t,
    actions: {
      createTask: (_project, input) => {
        tasks.push(input.title);
        return { id: 'T', key: 'SHOP-1' };
      },
      createInbox: () => ({ id: 'I' }),
      startRun: async () => {
        await slow;
        return { id: 'R' };
      },
    },
  });
  db.repos.projects.create({ slug, name: slug });
  service.create(
    { project: slug, name: 'nightly test', cron: '0 3 * * *', action: { kind: 'start_run', mode: 'test' } },
    owner,
  );
  const task = service.create(
    { project: slug, name: 'nightly deps', cron: '0 3 * * *', action: { kind: 'create_task', title: 'Update deps' } },
    owner,
  );
  t = Date.parse('2026-11-28T03:00:10.000Z');
  return { service, tasks, task, started };
}

describe('schedules due together with a slow one', () => {
  it('fires each due schedule once although the next tick comes while an action still runs', async () => {
    const { service, tasks, started } = setup();
    const first = service.tick();
    t += SCHEDULE_TICK_MS; // the timer of app.ts does not wait for the first tick
    const second = service.tick();
    await Promise.resolve();
    started();
    await Promise.all([first, second]);
    expect(tasks).toEqual(['Update deps']);
  });

  it('does not fire a schedule that was switched off while the tick waited for the one before it', async () => {
    const { service, tasks, task, started } = setup();
    const first = service.tick();
    service.patch(task.id, { enabled: false }, undefined, owner);
    started();
    await first;
    expect({ tasks, next: db.repos.schedules.get(task.id)!.next_run_at }).toEqual({ tasks: [], next: null });
  });

  it('does not fire a schedule that was deleted or moved to another time meanwhile', async () => {
    for (const change of ['delete', 'move'] as const) {
      const { service, tasks, task, started } = setup(change);
      const first = service.tick();
      if (change === 'delete') service.delete(task.id, owner);
      else service.patch(task.id, { cron: '0 5 * * *' }, undefined, owner);
      started();
      await first;
      expect(tasks, change).toEqual([]);
      if (change === 'move') expect(db.repos.schedules.get(task.id)!.next_run_at).toBe('2026-11-28T05:00:00.000Z');
    }
  });

  it('control: without a second tick both fire once', async () => {
    const { service, tasks, started } = setup();
    started();
    await service.tick();
    t += SCHEDULE_TICK_MS;
    await service.tick();
    expect(tasks).toEqual(['Update deps']);
  });
});
