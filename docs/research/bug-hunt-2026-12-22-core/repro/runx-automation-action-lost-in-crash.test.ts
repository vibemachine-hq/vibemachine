/**
 * VM-2222: a master that crashes while an automation's action runs (a webhook call, a run start) loses the action
 * without a trace: the execution stays 'running' for ever, the event is delivered again after the restart, and
 * AutomationService.execute (automations/service.ts) takes the unfinished row for a handled event.
 * Expected: the execution ends as failed and the rule's failure item opens (SPEC §17.11 "Every execution is logged as
 * an event; failures create inbox items"), or the action runs again. Control: an action that fails is reported.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AutomationService } from '../../../../packages/master/src/automations/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { OutboxDispatcher } from '../../../../packages/master/src/events/outbox.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

it('an action cut off by a crash is reported or run again after the restart', async () => {
  // The first process dies during the call: it never answers, and nothing of that process runs any more.
  const first = master(() => new Promise<Response>(() => undefined));
  const a = rule(first.service);
  first.bus.publish({ type: 'run.ended', actor: 'system', summary: 'dev run failed' });
  await new Promise((r) => setImmediate(r));
  expect(statuses(a.id)).toEqual(['running']);
  expect(calls).toBe(1);

  const second = master(() => Promise.resolve(new Response('ok')));
  await second.outbox.idle();
  expect({ status: statuses(a.id)[0], reported_or_repeated: items.length + calls - 1 }).toEqual({
    status: expect.stringMatching(/failed|succeeded/) as string,
    reported_or_repeated: 1,
  });
});
