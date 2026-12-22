/**
 * VM-2222: the owner answers two cards of a sleeping controller one after the other: the first answer wakes the session,
 * the second finds it `starting` and is dropped, because LiveAnswers only looks for a running or idle session. The same for
 * a session that is just starting. The controller goes on waiting for an answer that was given.
 * Expected: SPEC §4.5 "Live answers" (VM-141): "an item a controller created posts the answer into that controller's open
 * session"; VM-2018 for messages of the master: a controller that is starting gets them once its session runs.
 */
import type { InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveAnswers } from '../../../../packages/master/src/inbox/live-answers.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let inbox: InboxService;
beforeEach(() => {
  w = world();
  w.svc.startPendingDelivery();
  inbox = new InboxService({
    db: w.mdb,
    tasks: new TaskService({ db: w.mdb }),
    events: w.events,
    now: () => w.clock.now,
  });
  // As app.ts wires it (:4720).
  const live = new LiveAnswers({
    repos: w.mdb.repos,
    steer: async () => undefined,
    input: (run, text, itemId) => w.svc.controllerInput(run, text, 'system', [], { item_id: itemId }),
    globalProject: () => w.internal,
  } as never);
  w.events.subscribe((e) => {
    if (e.type === 'inbox.answered') void live.onAnswered(e.data as unknown as InboxItem).catch(() => undefined);
  });
});
afterEach(() => w.close());

const card = (title = 'Which region?') =>
  inbox.create(
    {
      type: 'question',
      title,
      project_id: w.shop.id,
      options: [
        { key: 'eu', label: 'Frankfurt' },
        { key: 'us', label: 'Virginia' },
      ],
    } as never,
    null,
    { kind: 'controller', actor: `controller:${w.shop.id}` } as never,
  );
const answer = (item: InboxItem) =>
  inbox.answer(w.mdb.repos.inbox.get(item.id)!, { option: 'eu' }, { kind: 'owner', actor: 'owner' } as never);
/** The node reports the session, then its first turn ends. */
async function runs(id: string) {
  w.mdb.repos.runs.update(id, { status: 'running', session_ref: 'S1' } as never);
  w.events.publish({
    type: 'run.started',
    actor: 'system',
    project_id: w.shop.id,
    run_id: id,
    summary: 'started',
    data: { run: w.stored(id), image: null },
  } as never);
  await settle();
  w.turnEnds(id);
  await settle();
}
const told = () => w.sent.filter((s) => s.text.includes('Frankfurt')).length;

describe("the owner's answer to a card of the project controller", () => {
  it('control: reaches the session while it runs', async () => {
    const first = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(first);
    answer(card());
    await settle();
    expect(told()).toBe(1);
  });

  it('two answers in a row to a sleeping controller: it gets both', async () => {
    const id = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(id);
    const cards = [card('Which region?'), card('Which domain?')];
    w.svc.idle(w.stored(id), 'idle', 'system');
    for (const item of cards) {
      answer(item);
      await settle();
    }
    await runs(id);
    const got = (title: string) => w.sent.filter((s) => s.text.includes(title)).length;
    expect({ region: got('Which region?'), domain: got('Which domain?') }).toEqual({ region: 1, domain: 1 });
  });

  it('reaches a session that is just starting (the owner wrote in the chat, then answered the card)', async () => {
    const first = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
    await runs(first);
    const item = card();
    w.svc.end(w.stored(first), 'stopped', 'refreshed (by owner)', 'owner');
    const next = (await w.svc.controllerSend(w.shop, 'go on with the release', 'owner')).run!.id;
    expect(w.stored(next).status).toBe('queued');
    answer(item);
    await settle();
    await runs(next);
    expect(told()).toBe(1);
  });
});
