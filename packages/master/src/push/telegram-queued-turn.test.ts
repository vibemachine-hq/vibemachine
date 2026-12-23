/**
 * VM-2339 (SPEC §11, chat with the global controller): a Telegram message is followed to the turn it starts, also when it
 * waits behind another turn or for the usage limit: that turn's text is the reply, and approvals are held until its end.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncPresetKeys } from '../auth/presets.js';
import { InboxService } from '../inbox/service.js';
import { GLOBAL_CONTROLLER_ACTOR as GC, TelegramChannel, type TelegramApi } from './telegram.js';
import { TaskService } from '../tasks/index.js';
import { putConfig } from '../../test/notify-rows.js';
import { settle, world } from '../../test/global-controller-world.js';

let w: ReturnType<typeof world>;
let tg: TelegramChannel;
let inbox: InboxService;
let updates: unknown[];
let replies: string[];
let session: string;

beforeEach(async () => {
  w = world();
  updates = [];
  replies = [];
  putConfig(w.mdb.repos, {
    notifications: {
      channels: ['telegram'],
      telegram: { bot_token_secret: 'TG_BOT', chat_id: '42', controller_chat: true },
    },
  });
  // The preset that lets the global controller answer approvals (`vibem config danger on allow_approvals`), as the
  // config service stores it; the Telegram hold must win over it.
  const doc = {
    ...w.mdb.repos.config.get()!.data,
    permissions_presets: { allow_approvals: '2026-12-22T20:00:00.000Z' },
  };
  w.mdb.repos.config.put(syncPresetKeys({}, doc as never, 'global', w.clock.now) as never);
  const api: TelegramApi = {
    async call(_token, method, body) {
      if (method === 'getUpdates') return updates.splice(0);
      if (method === 'sendMessage') return (replies.push(String(body['text'])), { message_id: 1, chat: { id: 42 } });
      return true;
    },
  };
  inbox = new InboxService({
    db: w.mdb,
    tasks: new TaskService({ db: w.mdb }),
    now: () => w.clock.now,
    // As app.ts wires it.
    approvalHold: (_item, who) => (who.actor === GC && tg.chatTurnOpen() ? 'held: a Telegram turn runs' : null),
  });
  // As app.ts wires it: the run service's turn tracking hears each `run.event` first, then the channel.
  w.events.subscribe((e) => {
    const data = e.data as { run_id: string; entries: { events: { kind: string }[] }[] };
    if (e.type === 'run.event')
      w.svc.onRunEvents(
        data.run_id,
        data.entries.flatMap((x) => x.events),
      );
  });
  tg = new TelegramChannel({
    repos: w.mdb.repos,
    vault: { get: (n) => (n === 'TG_BOT' ? {} : undefined), reveal: () => '123:fake' },
    api,
    now: () => w.clock.now,
    answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'telegram'),
    controller: { say: (text) => w.gc.say(text, 'owner', [], { meta: { via: 'telegram' } }), actor: () => GC },
    events: w.events,
  });
  session = (await w.gc.say('good morning', 'owner')).id;
  w.ready(session);
  w.sent.length = 0;
});
afterEach(() => {
  tg.close();
  w.close();
});

/** What the transcript ingest publishes for the entries of a turn. */
function turn(events: Record<string, unknown>[]) {
  w.events.publish({
    type: 'run.event',
    actor: 'system',
    project_id: w.internal.id,
    run_id: session,
    summary: 'run event',
    data: { run_id: session, entries: [{ seq: 1, at: '', events }] },
  } as never);
}
const telegram = async (text: string) => {
  updates = [{ update_id: 1, message: { message_id: 1, chat: { id: 42 }, text } }];
  await tg.poll();
};
const RESULT = { kind: 'result', ok: true };

describe('a Telegram message to the global controller', () => {
  it('control: the session is free, so its next turn is the reply, and approvals are held until its result', async () => {
    await telegram('How is the backlog?');
    expect(w.sent.map((s) => s.text)).toEqual(['How is the backlog?']);
    expect(tg.chatTurnOpen()).toBe(true);
    turn([{ kind: 'text', text: '3 tasks open.' }, RESULT]);
    await settle();
    expect(replies).toEqual(['3 tasks open.']);
  });

  it('sent during a turn of the web chat: the reply is the answer to it, not the text of the other turn', async () => {
    await w.gc.say('summarize the private report', 'owner');
    await telegram('How is the backlog?');
    expect(w.sent.map((s) => s.text)).toEqual(['summarize the private report']);
    turn([{ kind: 'text', text: 'The report says: …' }, RESULT]);
    await settle();
    // Now the message goes in and has its own turn.
    expect(w.sent.map((s) => s.text)).toEqual(['summarize the private report', 'How is the backlog?']);
    turn([{ kind: 'text', text: '3 tasks open.' }, RESULT]);
    await settle();
    expect(replies).toEqual(['3 tasks open.']);
  });

  const approval = () =>
    inbox.create(
      {
        type: 'approval',
        title: 'Deploy to production?',
        options: [{ key: 'approve', label: 'Approve' }],
        project_id: w.shop.id,
      } as never,
      null,
      { kind: 'controller', actor: `controller:${w.shop.id}` } as never,
    );

  it('control: the session is free, so the controller answers no approval in the turn the message starts', async () => {
    const item = approval();
    await telegram('approve the open deploy');
    turn([{ kind: 'text', text: 'Approving it …' }]);
    expect(() => inbox.answer(item, { option: 'approve' }, { kind: 'controller', actor: GC } as never)).toThrow(
      'held: a Telegram turn runs',
    );
    expect(w.mdb.repos.inbox.get(item.id)!.status).toBe('open');
  });

  it('sent during a turn of the web chat: the controller still answers no approval in the turn it starts', async () => {
    const item = approval();
    await w.gc.say('plan the week', 'owner');
    await telegram('approve the open deploy');
    turn([{ kind: 'text', text: 'Planned.' }, RESULT]);
    await settle();
    expect(w.sent.at(-1)!.text).toBe('approve the open deploy');
    // The turn of the Telegram message runs now.
    turn([{ kind: 'text', text: 'Approving it …' }]);
    let refused: unknown = null;
    try {
      inbox.answer(item, { option: 'approve' }, { kind: 'controller', actor: GC } as never);
    } catch (err) {
      refused = (err as Error).message;
    }
    expect({ open: tg.chatTurnOpen(), status: w.mdb.repos.inbox.get(item.id)!.status, refused }).toEqual({
      open: true,
      status: 'open',
      refused: expect.stringContaining('held: a Telegram turn runs'),
    });
  });

  it('two Telegram messages in a row: both are answered, and approvals stay held in the second turn too', async () => {
    const item = approval();
    await telegram('How is the backlog?');
    await telegram('approve the open deploy');
    turn([{ kind: 'text', text: '3 tasks open.' }, RESULT]);
    await settle();
    expect(w.sent.map((s) => s.text)).toEqual(['How is the backlog?', 'approve the open deploy']);
    // The second message's own turn runs now; no web chat was involved.
    turn([{ kind: 'text', text: 'Approving it …' }]);
    let refused: unknown = null;
    try {
      inbox.answer(item, { option: 'approve' }, { kind: 'controller', actor: GC } as never);
    } catch (err) {
      refused = (err as Error).message;
    }
    turn([RESULT]);
    await settle();
    expect({ refused, status: w.mdb.repos.inbox.get(item.id)!.status, replies }).toEqual({
      refused: expect.stringContaining('held: a Telegram turn runs'),
      status: 'open',
      replies: ['3 tasks open.', 'Approving it …'],
    });
  });

  it('held for the usage limit: approvals stay held until the turn it starts after the reset ends', async () => {
    const [account] = w.accounts.list();
    const until = new Date(w.clock.now + 3_600_000).toISOString();
    w.mdb.repos.accounts.update(account!.id, { state: 'limited', limited_until: until } as never);
    await telegram('approve the open deploy');
    expect(w.sent).toEqual([]);
    expect(replies).toEqual([expect.stringContaining('Your message waits')]);
    expect(tg.chatTurnOpen()).toBe(true);
    w.clock.now += 3_600_001;
    w.mdb.repos.accounts.update(account!.id, { state: 'ok', limited_until: null } as never);
    await w.svc.deliverPending();
    await settle();
    expect(w.sent.at(-1)!.text).toContain('approve the open deploy');
    expect(w.mdb.repos.controllerPending.list()).toEqual([]);
    expect(tg.chatTurnOpen()).toBe(true);
    turn([{ kind: 'text', text: 'Approve it in VibeMachine.' }, RESULT]);
    await settle();
    expect(replies.at(-1)).toBe('Approve it in VibeMachine.');
    expect(tg.chatTurnOpen()).toBe(false);
  });

  it('a queued message that is removed holds nothing any more', async () => {
    await w.gc.say('plan the week', 'owner');
    await telegram('never mind');
    expect(tg.chatTurnOpen()).toBe(true);
    const queued = w.svc.inputs(w.stored(session)).items.find((i) => i.state === 'queued')!;
    w.svc.removeInput(w.stored(session), queued.id, 'owner', true);
    expect(tg.chatTurnOpen()).toBe(false);
    turn([{ kind: 'text', text: 'Planned.' }, RESULT]);
    await settle();
    expect(replies).toEqual([]);
  });
});
