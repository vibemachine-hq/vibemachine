/**
 * VM-2222: `POST /controller/chats {text}` stores the chat before its first message is sent. When no session can start (no
 * node ready, the budget is used up) the call answers with an error but the empty chat stays and counts to the five: after
 * four tries the owner gets `chat_limit` instead of the reason.
 * At the usage limit the refused message is even held, so every further try repeats the work after the reset.
 * Expected: a call that fails leaves nothing behind (SPEC §10 "Chats", VM-2116: "at most 5 open chats").
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { world } from './gchat-world.js';

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});
afterEach(() => w.close());

const nodeIs = (status: string) => {
  const node = w.mdb.repos.nodes.list()[0]!;
  w.mdb.repos.nodes.update(node.id, { status } as never);
};
const tryOpen = () =>
  w.gc.openChat({ text: 'why is the shop slow?' }, 'owner').then(
    () => 'opened',
    (err: { details?: { reason?: string }; message: string }) => err.details?.reason ?? err.message,
  );

describe('a new chat of the global controller whose first message is refused', () => {
  it('control: with a ready node the chat opens', async () => {
    expect(await tryOpen()).toBe('opened');
    expect(w.gc.chats().items).toHaveLength(2);
  });

  it('leaves no empty chat behind', async () => {
    nodeIs('offline');
    expect(await tryOpen()).not.toBe('opened');
    expect(w.gc.chats().items.map((c) => c.id)).toEqual(['main']);
  });

  it('gives the same answer the fifth time and works once the node is back', async () => {
    nodeIs('offline');
    const first = await tryOpen();
    const answers = [first];
    for (let i = 0; i < 4; i++) answers.push(await tryOpen());
    nodeIs('ready');
    answers.push(await tryOpen());
    expect(answers).toEqual([first, first, first, first, first, 'opened']);
  });

  // At the usage limit the call is refused too, but its message is held and goes in after the reset: every try the owner
  // makes after the error starts one more chat that does the same work.
  it('at the usage limit, three tries do not start three chats with the same message after the reset', async () => {
    const account = w.mdb.repos.accounts.list()[0]!;
    const until = '2026-12-22T12:00:00.000Z';
    w.mdb.repos.accounts.update(account.id, { state: 'limited', limited_until: until } as never);
    const answers: string[] = [];
    // A person tries again as long as the call fails.
    for (let i = 0; i < 3 && answers.at(-1) !== 'opened'; i++) answers.push(await tryOpen());
    w.clock.now = Date.parse('2026-12-22T12:01:00.000Z');
    w.mdb.repos.accounts.update(account.id, { state: 'ok', limited_until: null } as never);
    await w.svc.deliverPending();
    const started = w.sent.filter((s) => s.kind === 'start' && s.text.includes('why is the shop slow?')).length;
    expect(started, `chats that started the work (answers: ${answers.join()})`).toBeLessThanOrEqual(1);
  });
});
