/**
 * VM-2363 (found by bug hunt VM-2222): a controller session that is being refreshed (Fresh context, danger mode, a move
 * to another account, closing its chat) stays `running` until its node confirms the stop. An answer or message that came
 * in meanwhile was queued behind the ending turn and dropped with the session. It is over: they start the next one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatForms } from './chat-forms.js';
import { ChatRequests, sessionOpen } from './chat-requests.js';
import { settle, world } from '../../test/global-controller-world.js';

let w: ReturnType<typeof world>;
let requests: ChatRequests;
let session: string;
beforeEach(async () => {
  w = world();
  requests = new ChatRequests({
    repos: w.mdb.repos,
    forms: new ChatForms({ repos: w.mdb.repos }),
    now: () => w.clock.now,
    // As app.ts wires it.
    deliver: async (r, project, text, actor, attachments = []) =>
      sessionOpen(r)
        ? w.svc.controllerInput(r, text, actor, attachments)
        : w.svc.controllerSay(project, text, actor, attachments),
  });
  session = (await w.svc.controllerSend(w.shop, 'plan the release', 'owner')).run!.id;
  w.ready(session);
});
afterEach(() => w.close());

const question = () =>
  requests.create(
    session,
    {
      kind: 'questions',
      spec: { title: 'Deploy setup', questions: [{ id: 'port', question: 'Which port?', options: ['3118', '3117'] }] },
    } as never,
    { kind: 'owner' } as never,
    `controller:${w.shop.id}`,
  );
const answered = async (id: string) =>
  requests.answer(id, { answers: { port: { selected: ['3118'] } } }, 'owner').then(
    (r) => r.state,
    () => 'refused',
  );
/** The node confirms the stop: the session is over. */
const stopped = () => w.svc.end(w.stored(session), 'stopped', w.stored(session).reason!, 'system');

describe('an answer that comes while the session is being refreshed', () => {
  it('control: a chat message sent at that moment starts the fresh session', async () => {
    await w.svc.controllerSend(w.shop, 'write it down', 'owner');
    await w.svc.controllerRefresh(w.shop, 'owner');
    expect(w.stored(session)).toMatchObject({ status: 'running', reason: expect.stringMatching(/^refreshed \(/) });
    w.sent.length = 0;
    await w.svc.controllerSend(w.shop, 'use port 3118', 'owner');
    expect(w.sent.map((s) => [s.kind, s.run === session])).toEqual([['start', false]]);
  });

  it('an answer with the turn over starts the fresh session too', async () => {
    const req = question();
    await w.svc.controllerRefresh(w.shop, 'owner');
    w.sent.length = 0;
    expect(await answered(req.id)).toBe('answered');
    expect(w.sent.map((s) => [s.kind, s.run === session, s.text.includes('3118')])).toEqual([['start', false, true]]);
  });

  it("the owner's answer to a question of the session is not lost while its turn runs", async () => {
    const req = question();
    await w.svc.controllerSend(w.shop, 'write it down', 'owner');
    await w.svc.controllerRefresh(w.shop, 'owner');
    w.sent.length = 0;
    const state = await answered(req.id);
    stopped();
    await settle();
    const got = w.sent.filter((s) => s.run !== session && s.text.includes('3118'));
    expect({ state, delivered: got.length }).toEqual({ state: 'answered', delivered: 1 });
  });

  it('a chat message sent while the stop is still on its way to the node is not lost either (its turn runs)', async () => {
    await w.svc.controllerSend(w.shop, 'write it down', 'owner');
    let open!: () => void;
    w.gate.wait = new Promise((r) => (open = r));
    const refresh = w.svc.controllerRefresh(w.shop, 'owner'); // e.g. Fresh context, or closing a global chat
    await settle();
    const sending = w.svc.controllerSend(w.shop, 'use port 3118', 'owner');
    open();
    await Promise.all([refresh, sending]);
    stopped();
    await settle();
    expect(w.sent.filter((s) => s.text.includes('use port 3118')).map((s) => [s.kind, s.run === session])).toEqual([
      ['start', false],
    ]);
  });

  it('an inbox answer or message sent to the session itself goes to the fresh one', async () => {
    await w.svc.controllerSend(w.shop, 'write it down', 'owner');
    await w.svc.controllerRefresh(w.shop, 'owner');
    w.sent.length = 0;
    const got = await w.svc.controllerInput(w.stored(session), 'use port 3118', 'system', [], {
      hold_if_unavailable: true,
    });
    expect(got.id).not.toBe(session);
    // A second one while the fresh session starts is held for it, not lost.
    await w.svc.controllerInput(w.stored(session), 'and region eu', 'system', [], { hold_if_unavailable: true });
    stopped();
    await settle();
    expect(w.sent.map((s) => [s.kind, s.run, s.text.includes('use port 3118')])).toEqual([['start', got.id, true]]);
    expect(w.mdb.repos.controllerPending.list(w.shop.id).map((m) => m.text)).toEqual(['and region eu']);
  });

  it('a stop that fails takes the mark back: the session goes on', async () => {
    const stop = vi.spyOn(w.svc, 'stop').mockRejectedValueOnce(new Error('no'));
    await expect(w.svc.controllerRefresh(w.shop, 'owner')).rejects.toThrow('no');
    stop.mockRestore();
    expect(w.stored(session)).toMatchObject({ status: 'running', reason: null });
    expect(w.stored(session).stamps?.stop_pending).toBeUndefined();
    w.sent.length = 0;
    await w.svc.controllerInput(w.stored(session), 'go on', 'owner');
    expect(w.sent.map((s) => [s.kind, s.run])).toEqual([['input', session]]);
  });

  it('the stop is stored before the node is asked, and cleared once it took it', async () => {
    let open!: () => void;
    w.gate.wait = new Promise((r) => (open = r));
    const refresh = w.svc.controllerRefresh(w.shop, 'owner');
    expect(w.stored(session).stamps?.stop_pending).toMatchObject({ reason: 'refreshed (by owner)', kill: false });
    open();
    await refresh;
    expect(w.stored(session).stamps?.stop_pending).toBeUndefined();
    expect(w.svc.stopRequested(session)).toBe('refreshed (by owner)');
  });

  it('a message for a chat of the global controller that is being closed goes to the main chat', async () => {
    const chat = await w.gc.openChat({ title: 'Releases', text: 'plan 0.6' }, 'owner');
    const side = w.ready(chat.run_id!).id;
    let open!: () => void;
    w.gate.wait = new Promise((r) => (open = r));
    const closing = w.gc.closeChat(chat.id, 'owner');
    await settle();
    w.sent.length = 0;
    const sending = w.svc.controllerInput(w.stored(side), 'use port 3118', 'system', [], { hold_if_unavailable: true });
    open();
    await closing;
    const got = await sending;
    expect(got.id).not.toBe(side);
    expect(got.chat_id ?? null).toBeNull();
    expect(w.sent.map((s) => [s.kind, s.run])).toEqual([['start', got.id]]);
  });
});
