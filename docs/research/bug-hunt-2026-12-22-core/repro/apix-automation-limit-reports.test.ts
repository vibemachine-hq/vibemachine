/**
 * VM-2222 (apix-automation-limit-reports): an automation at its hourly limit files a new blocking inbox item each time
 * one of its slots gets free and the next event is over the limit again, up to `max_per_hour` items an hour; nothing
 * closes them.
 * Expected: the limit is reported once (API.md "Automations": "skips further executions in a rolling hour and reports
 * that once"; SPEC 17.11).
 */
import type { ActivityEvent } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AutomationService } from '../../../../packages/master/src/automations/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const MIN = 60_000;
const start = Date.parse('2026-12-01T10:00:00.000Z');
let db: MasterDatabase;
let t: number;
let items: { title: string; at: number }[];
let service: AutomationService;
let project: string;
let seq = 0;

beforeEach(() => {
  t = start;
  seq = 0;
  items = [];
  db = memoryDb();
  service = new AutomationService({
    repos: db.repos,
    now: () => t,
    actions: {
      createTask: () => ({ id: 'task', key: 'T-1' }),
      createInbox: (_project, input) => {
        items.push({ title: input.title, at: t });
        return { id: `item${items.length}` };
      },
      startRun: () => Promise.resolve({ id: 'run' }),
    },
  });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  service.create(
    {
      project: 'shop',
      name: 'note',
      when: { events: ['run.ended'] },
      then: { kind: 'create_task', title: 'Look' },
      max_per_hour: 3,
    },
    'owner',
  );
});
afterEach(() => db.close());

/** Events at these minutes after the start. */
async function events(minutes: number[]): Promise<void> {
  for (const m of minutes) {
    t = start + m * MIN;
    const row = { seq: ++seq, type: 'run.ended', actor: 'system', project_id: project, data: {} };
    await service.onEvent(row as never as ActivityEvent);
  }
}

it('control: reports the limit once while no slot gets free', async () => {
  await events([0, 20, 40, 45, 50, 55]);
  expect(items).toHaveLength(1);
});

it('reports the limit once while the rule stays at it', async () => {
  // Three slots, used at 0, 20 and 40; after an hour each slot gets free again and is used at once.
  await events([0, 20, 40, 45, 61, 65, 81, 85, 101, 105, 121, 125, 141, 145]);
  expect(items.map((i) => i.title)).toEqual(['Automation note paused by its limit']);
});
