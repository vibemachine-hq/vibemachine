// VM-2447 (found by VM-2222): a master that died while an automation's action ran left its execution `running` for ever and
// told nobody. After the restart it ends as failed and is reported; the action is not repeated (SPEC §17.11).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AutomationService } from './index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { OutboxDispatcher } from '../events/outbox.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let items: string[];
let calls: number;

beforeEach(() => {
  db = memoryDb();
  items = [];
  calls = 0;
});
afterEach(() => db.close());

/** One master process: the event bus, the outbox and the automations, as app.ts wires them. */
function master(fetcher: () => Promise<Response>) {
  const bus = new EventBus({ repos: db.repos, transaction: db.transaction });
  const service = new AutomationService({
    repos: db.repos,
    events: bus,
    fetch: (() => {
      calls++;
      return fetcher();
    }) as never,
    actions: {
      createTask: () => ({ id: 't', key: 'T-1' }),
      createInbox: (_p, input) => {
        items.push(input.title);
        return { id: 'i' };
      },
      startRun: () => Promise.resolve({ id: 'r' }),
    },
  });
  const outbox = new OutboxDispatcher({ repos: db.repos, bus });
  outbox.register(service.consumer());
  outbox.start();
  return { bus, service, outbox };
}
const rule = (service: AutomationService) =>
  service.create(
    {
      name: 'tell the pager',
      when: { events: ['run.ended'] },
      then: { kind: 'webhook', url: 'https://pager.example.com/hook' },
    } as never,
    'owner',
  );
const statuses = (id: string) => db.repos.automations.executions(id).map((e) => e.status);

it('control: an action that fails is recorded and reported', async () => {
  const m = master(() => Promise.reject(new Error('connect ECONNREFUSED')));
  const a = rule(m.service);
  m.bus.publish({ type: 'run.ended', actor: 'system', summary: 'dev run failed' });
  await m.outbox.idle();
  expect(statuses(a.id)).toEqual(['failed']);
  expect(items).toHaveLength(1);
});

/** The first process dies during the call: it never answers, and nothing of that process runs any more. */
async function crash(patch: object = {}) {
  const first = master(() => new Promise<Response>(() => undefined));
  const a = rule(first.service);
  db.repos.automations.update(a.id, patch);
  first.bus.publish({ type: 'run.ended', actor: 'system', summary: 'dev run failed' });
  await new Promise((r) => setImmediate(r));
  expect(statuses(a.id)).toEqual(['running']);
  expect(calls).toBe(1);
  return a;
}
const failedEvents = () => db.repos.events.list({}).filter((e) => e.type === 'automation.failed');

// With max_per_hour 1 the cut-off execution itself fills the limit when its event comes again.
it.each([{}, { max_per_hour: 1 }])(
  'an action cut off by a crash fails and is reported once, not repeated (%j)',
  async (patch) => {
    const a = await crash(patch);
    const second = master(() => Promise.resolve(new Response('ok')));
    await second.outbox.idle();
    expect(statuses(a.id)).toEqual(['failed']);
    expect(db.repos.automations.executions(a.id)[0]?.error).toContain('interrupted by a master restart');
    expect(failedEvents()).toHaveLength(1);
    expect(items).toEqual(['Automation tell the pager failed']);
    expect(calls).toBe(1);
  },
);

it('also when the rule was switched off meanwhile; a later start reports nothing again', async () => {
  const a = await crash();
  db.repos.automations.update(a.id, { enabled: false });
  await master(() => Promise.resolve(new Response('ok'))).outbox.idle();
  await master(() => Promise.resolve(new Response('ok'))).outbox.idle();
  expect(statuses(a.id)).toEqual(['failed']);
  expect(items).toHaveLength(1);
});

it('an action of this process that still runs is left alone', async () => {
  let answer: (r: Response) => void = () => undefined;
  const m = master(() => new Promise<Response>((r) => (answer = r)));
  const a = rule(m.service);
  m.bus.publish({ type: 'run.ended', actor: 'system', summary: 'dev run failed' });
  m.bus.publish({ type: 'task.updated', actor: 'system', summary: 'other' });
  await new Promise((r) => setImmediate(r));
  expect(statuses(a.id)).toEqual(['running']);
  answer(new Response('ok'));
  await m.outbox.idle();
  expect(statuses(a.id)).toEqual(['succeeded']);
  expect(items).toEqual([]);
});
