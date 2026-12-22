/**
 * VM-2222: a controller session that is being refreshed (Fresh context, danger mode, a move to another account) stays
 * `running` until its node confirms the stop. What comes in while its turn is still counted as running is queued behind
 * that turn on the master (`controllerInput` and ChatRequests.deliver do not look at `refreshPending`) and dropped when
 * the session ends. The request is answered for good. With the turn over, the node refuses the input ("the run is
 * stopping") and the request stays open, so the owner can answer again (second control).
 * Expected: as `controllerSend` does (VM-1418): "a session whose refresh the node has not confirmed yet is over: the
 * message starts the fresh one".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatForms } from '../../../../packages/master/src/runs/chat-forms.js';
import { ChatRequests, sessionOpen } from '../../../../packages/master/src/runs/chat-requests.js';
import { settle, world } from './gchat-world.js';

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

  it('control: with the turn over the node refuses the answer and the question stays open', async () => {
    const req = question();
    await w.svc.controllerRefresh(w.shop, 'owner');
    expect(await answered(req.id)).toBe('refused');
    expect(w.mdb.repos.chatRequests.get(req.id)!.state).toBe('pending');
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
});
