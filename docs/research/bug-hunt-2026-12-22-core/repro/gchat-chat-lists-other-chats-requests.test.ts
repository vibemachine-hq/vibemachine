/**
 * VM-2222: a global controller chat lists the waiting follow-ups of the other chats, and the pending windows of their
 * ended sessions, as its own: `ChatRequests.inherited` goes by project and ignores the chat (VM-2120).
 * Expected: SPEC §10 "Chats" (VM-2116/VM-2117): "each chat its own history, request windows and follow-up cards"; "a
 * session's chat requests, follow-ups and their answers return to its chat".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { settle, world } from './gchat-world.js';

let w: ReturnType<typeof world>;
let requests: ChatRequests;
beforeEach(() => {
  w = world();
  requests = new ChatRequests({
    repos: w.mdb.repos,
    followUps: new ChatFollowUps({ repos: w.mdb.repos, now: () => w.clock.now }),
    now: () => w.clock.now,
    deliver: async (r) => r,
  } as never);
});
afterEach(() => w.close());

const followUp = (run: string, title: string) =>
  requests.create(
    run,
    {
      kind: 'follow_up',
      spec: { title, instruction: title, when: { on: 'time', at: '2026-12-22T18:00:00.000Z' } },
    } as never,
    { kind: 'owner' } as never,
    'controller:global',
  );
const titles = (run: string) =>
  requests.list(run, { kind: 'owner' } as never).items.map((r) => (r.spec as { title: string }).title);

describe('the requests a chat of the global controller lists', () => {
  it("control: a fresh session of a chat lists the follow-ups of the chat's earlier session", async () => {
    const first = (await w.gc.say('plan the release', 'owner')).id;
    w.ready(first);
    followUp(first, 'check the release');
    w.svc.end(w.stored(first), 'stopped', 'refreshed (by owner)', 'owner');
    const next = (await w.gc.say('go on', 'owner')).id;
    expect(next).not.toBe(first);
    expect(titles(next)).toEqual(['check the release']);
  });

  it('a chat does not list what another chat waits for', async () => {
    const main = (await w.gc.say('plan the release', 'owner')).id;
    w.ready(main);
    const chat = await w.gc.openChat({ text: 'why is node pi slow?' }, 'owner');
    w.ready(chat.run_id!);
    followUp(main, 'check the release');
    followUp(chat.run_id!, 'look at the swap again');
    await settle();
    expect({ main: titles(main), other: titles(chat.run_id!) }).toEqual({
      main: ['check the release'],
      other: ['look at the swap again'],
    });
  });
});
