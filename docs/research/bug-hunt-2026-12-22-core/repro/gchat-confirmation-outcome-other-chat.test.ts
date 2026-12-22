/**
 * VM-2222: the outcome of a call the owner approved goes to the global controller chat the owner happens to write in next,
 * not to the chat that made the call: `controllerSend` asks for the notes of `controller:global`, whatever the chat, and
 * `takeNotes` marks them delivered. The chat that waits for the outcome never gets it.
 * Expected: SPEC (VM-1035): the controller "gets the outcome as context with the owner's next message"; SPEC §10 "Chats"
 * (VM-2116): each chat is "its own chain of controller sessions with its own … context", what a session asked for returns
 * to its chat.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfirmationService } from '../../../../packages/master/src/confirmations/service.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
  const inbox = new InboxService({ db: w.mdb, tasks: new TaskService({ db: w.mdb }), now: () => w.clock.now });
  const confirmations = new ConfirmationService({ repos: w.mdb.repos, inbox, now: () => w.clock.now });
  // As app.ts wires it (:4835).
  w.svc.setControllerNotes((actor) => confirmations.takeNotes(actor));
});
afterEach(() => w.close());

/** A destructive call of the session `run`, approved by the owner and executed by the master (VM-1035). */
function approvedCall(run: string) {
  const item = w.mdb.repos.inbox.create({
    type: 'approval',
    title: 'Confirm: archive project shop',
    project_id: null,
    created_by: 'controller:global',
    gate: 'confirm',
    options: [],
    run_id: run,
  } as never);
  w.mdb.repos.confirmations.create({
    inbox_item_id: item.id,
    operation_id: 'archiveProject',
    fingerprint: `call-of-${run}`,
    actor: 'controller:global',
    request: { method: 'POST', url: '/api/v1/projects/shop/archive', summary: 'archive project shop' },
  } as never);
  w.mdb.repos.confirmations.update(item.id, {
    state: 'done',
    result: { status: 200, body: { ok: true } },
    finished_at: '2026-12-22T10:01:00.000Z',
  } as never);
  return item.id;
}

const told = (id: string) => w.sent.filter((s) => s.run === id && s.text.includes('Outcomes of your calls')).length;

describe('the outcome of an approved call with two global chats open', () => {
  it('control: the owner writes in the chat that made the call: it gets the outcome', async () => {
    const main = (await w.gc.say('archive the shop project', 'owner')).id;
    w.ready(main);
    const chat = await w.gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    w.ready(chat.run_id!);
    approvedCall(main);
    w.sent.length = 0;
    await w.gc.say('and now the changelog', 'owner');
    await settle();
    expect({ main: told(main), other: told(chat.run_id!) }).toEqual({ main: 1, other: 0 });
  });

  it('goes to the chat that made the call', async () => {
    const main = (await w.gc.say('archive the shop project', 'owner')).id;
    w.ready(main);
    const chat = await w.gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    w.ready(chat.run_id!);
    approvedCall(main);
    w.sent.length = 0;

    // The owner first goes on in the other chat, then comes back.
    await w.gc.say('check its swap too', 'owner', [], { chat: chat.id });
    await w.gc.say('and now the changelog', 'owner');
    await settle();
    expect({ main: told(main), other: told(chat.run_id!) }).toEqual({ main: 1, other: 0 });
  });
});
