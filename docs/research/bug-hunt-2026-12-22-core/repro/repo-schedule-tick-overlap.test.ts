/**
 * VM-2222 (repo-schedule-tick-overlap): ScheduleService.tick reads all due schedules once and runs their actions one
 * after the other. app.ts starts a tick every 30 s without waiting for the last one. When one action takes longer than
 * that (a run start waiting for its node), the next tick fires the schedules behind it, and the first tick then fires
 * them a second time from its old list, also when they were switched off meanwhile.
 * Expected: SPEC 17.38 "fires each enabled schedule whose next_run_at passed **once**"; the comment in tick():
 * "Claim first ... so a slow action is never fired twice".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ScheduleService, SCHEDULE_TICK_MS } from '../../../../packages/master/src/schedules/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const owner = { actor: 'owner', project: null };
let db: MasterDatabase;
let t: number;

beforeEach(() => {
  t = Date.parse('2026-11-27T10:00:00.000Z');
  db = memoryDb();
  db.repos.config.put({ schedule: { timezone: 'UTC' } });
});
afterEach(() => db.close());

/** A nightly run start that waits for `started`, and a nightly task, both due at 03:00. */
function setup() {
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
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  service.create(
    { project: 'shop', name: 'nightly test', cron: '0 3 * * *', action: { kind: 'start_run', mode: 'test' } },
    owner,
  );
  const task = service.create(
    { project: 'shop', name: 'nightly deps', cron: '0 3 * * *', action: { kind: 'create_task', title: 'Update deps' } },
    owner,
  );
  t = Date.parse('2026-11-28T03:00:10.000Z');
  return { service, tasks, task, started };
}

describe('VM-2222 schedules due together with a slow one', () => {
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

  it('control: without a second tick both fire once', async () => {
    const { service, tasks, started } = setup();
    started();
    await service.tick();
    t += SCHEDULE_TICK_MS;
    await service.tick();
    expect(tasks).toEqual(['Update deps']);
  });
});
