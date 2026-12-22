/**
 * VM-2222: a controller session that sleeps past its context warning is ended and the message starts a fresh one, but
 * `controllerSayNow` does not look at the session again after its awaits: two messages in the same tick (two follow-ups
 * of one trigger, the diagnoses of a lost node's runs) end it twice and each start a session of their own. The same gap
 * is in `start()`, which checks a message's files before it creates the run.
 * Expected: SPEC §1/§2 "one pinned chat per project"; a message the controller cannot take while its session starts is
 * held and goes in once it runs (VM-2018).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { FollowupService } from '../../../../packages/master/src/tasks/followups.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let tasks: TaskService;
let followups: FollowupService;
const owner = { kind: 'owner', actor: 'owner' } as const;

beforeEach(() => {
  w = world();
  tasks = new TaskService({ db: w.mdb, events: w.events });
  // As app.ts wires it (:4902).
  followups = new FollowupService({
    db: w.mdb,
    tasks,
    events: w.events,
    sendController: (project: never, text: string) =>
      w.svc.controllerSend(project, text, 'system', [], { hold_if_unavailable: true }),
  } as never);
});
afterEach(() => {
  followups.stop();
  w.close();
});

/** The controller sleeps after a turn, with `tokens` of its 200k window used. */
async function asleep(tokens: number) {
  const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
  w.ready(id);
  w.svc.idle(w.stored(id), 'asleep', 'system');
  w.mdb.repos.runs.update(id, { context_tokens: tokens, context_window: 200_000 } as never);
  w.sent.length = 0;
  return id;
}

/** `count` follow-ups for the controller wait for one task; it is done now, the check fires them. */
async function fire(count: number) {
  const cart = tasks.create(w.shop.id, { title: 'Cart' } as never, owner);
  for (let i = 1; i <= count; i++) {
    followups.create(w.shop.id, { title: `Step ${i}`, when: `merged:${cart.key}`, for: 'controller' } as never, owner);
  }
  w.mdb.repos.tasks.update(cart.id, { status: 'done', done_at: '2026-12-22T10:00:00.000Z' } as never);
  expect(followups.check(w.shop.id)).toHaveLength(count);
  await settle();
}

const live = () =>
  (w.mdb.repos.runs.list({ project_id: w.shop.id }) as Run[]).filter(
    (r) => r.mode === 'controller' && ['queued', 'starting', 'running', 'idle'].includes(r.status),
  );
const starts = () => w.sent.filter((s) => s.kind === 'start').length;

describe('follow-ups that fire for a sleeping controller', () => {
  it('control: past the context warning, one follow-up starts one fresh session', async () => {
    const old = await asleep(170_000);
    await fire(1);
    expect(w.stored(old).status).toBe('stopped');
    expect({ starts: starts(), live: live().length }).toEqual({ starts: 1, live: 1 });
  });

  it('control: below the warning, two follow-ups wake the one session', async () => {
    const old = await asleep(50_000);
    await fire(2);
    expect(live().map((r) => r.id)).toEqual([old]);
  });

  it('past the context warning, two follow-ups start one fresh session', async () => {
    await asleep(170_000);
    await fire(2);
    expect({ starts: starts(), live: live().length }).toEqual({ starts: 1, live: 1 });
  });
});

describe('the first message of a controller without a session', () => {
  it('has a file: another message during the check of the file does not start a second session', async () => {
    const log = { name: 'cart.log', mime: 'text/plain', data: Buffer.from('total is wrong').toString('base64') };
    await Promise.allSettled([
      w.svc.controllerSend(w.shop, 'look at this log', 'owner', [log]),
      w.svc.controllerSend(w.shop, '[VibeMachine] Follow-up fired', 'system', [], { hold_if_unavailable: true }),
    ]);
    await settle();
    expect({ starts: starts(), live: live().length }).toEqual({ starts: 1, live: 1 });
  });
});
