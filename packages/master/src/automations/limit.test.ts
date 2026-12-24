/**
 * A rule that stays at its hourly limit is reported once (SPEC §17.11; VM-2475, found by bug hunt VM-2222): a slot that
 * gets free in the rolling hour is used at once, and the next event over the limit is no new report.
 */
import type { ActivityEvent, Automation } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HealthItems } from '../inbox/health.js';
import { AutomationService, limitKey } from './service.js';

const MIN = 60_000;
const start = Date.parse('2026-12-01T10:00:00.000Z');
/** Three slots, used at 0, 20 and 40; after an hour each gets free again and is used at once. */
const BUSY = [0, 20, 40, 45, 61, 65, 81, 85, 101, 105, 121, 125, 141, 145];

let db: MasterDatabase;
let t: number;
let seq: number;
let project: string;
let plain: string[];
let announced: string[];
let rule: Automation;

beforeEach(() => {
  t = start;
  seq = 0;
  plain = [];
  announced = [];
  db = memoryDb();
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
});
afterEach(() => db.close());

function setup(withHealth: boolean): AutomationService {
  const events = {
    publish: (e: { type: string }) => {
      if (e.type === 'inbox.created') announced.push(e.type);
    },
  };
  const service = new AutomationService({
    repos: db.repos,
    now: () => t,
    ...(withHealth ? { health: new HealthItems({ repos: db.repos, events: events as never, now: () => t }) } : {}),
    actions: {
      createTask: () => ({ id: 'task', key: 'T-1' }),
      createInbox: (_project, input) => {
        plain.push(input.title);
        return { id: `item${plain.length}` };
      },
      startRun: () => Promise.resolve({ id: 'run' }),
    },
  });
  rule = service.create(
    {
      project: 'shop',
      name: 'note',
      when: { events: ['run.ended'] },
      then: { kind: 'create_task', title: 'Look' },
      max_per_hour: 3,
    },
    'owner',
  );
  return service;
}

/** Events at these minutes after the start, the timer after each. */
async function events(service: AutomationService, minutes: number[]): Promise<void> {
  for (const m of minutes) {
    t = start + m * MIN;
    const row = { seq: ++seq, type: 'run.ended', actor: 'system', project_id: project, data: {} };
    await service.onEvent(row as never as ActivityEvent);
    service.settleLimits();
  }
}
const items = () => db.repos.inbox.list({}).filter((i) => i.dedup_key === limitKey(rule.id));

it('reports the limit once without health items too', async () => {
  await events(setup(false), BUSY);
  expect(plain).toEqual(['Automation note paused by its limit']);
});

describe('the health item of a rule at its limit', () => {
  it('is one, announced once, while the rule stays at its limit', async () => {
    await events(setup(true), BUSY);
    expect(items()).toMatchObject([
      { type: 'health', status: 'open', title: 'Automation note paused by its limit', project_id: project },
    ]);
    expect(announced).toHaveLength(1);
    expect(plain).toEqual([]);
  });

  it('is resolved after an hour without a skipped event', async () => {
    const service = setup(true);
    await events(service, [0, 20, 40, 45]);
    t = start + 104 * MIN;
    service.settleLimits();
    expect(items()[0]!.status).toBe('open');
    t = start + 106 * MIN;
    service.settleLimits();
    expect(items()[0]!.status).toBe('resolved');
  });

  it('is resolved when the rule is changed or removed', async () => {
    const service = setup(true);
    await events(service, [0, 1, 2, 3]);
    service.patch(rule.id, { max_per_hour: 4 }, undefined, 'owner');
    expect(items()[0]!.status).toBe('resolved');
    await events(service, [4, 5]);
    expect(items()).toMatchObject([{ status: 'open' }]); // over the new limit: the same item again
    service.delete(rule.id, 'owner');
    expect(items()[0]!.status).toBe('resolved');
  });
});
