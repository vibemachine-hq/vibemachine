/**
 * Two-way Telegram chat with the global controller (task VM-842) against a fake Bot API: a message from the configured
 * chat that answers no item reaches the controller and the text of its turn comes back; messages from other chats are
 * ignored and audited; approvals the global controller asks for (confirmations, gated actions) are never answered
 * from Telegram, and while a Telegram turn runs the controller cannot approve them itself either.
 */
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putConfig } from '../../test/notify-rows.js';
import type { MasterDatabase } from '../db/index.js';
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';
import { callbackData, CHAT_TURN_MS, GLOBAL_CONTROLLER_ACTOR, TelegramChannel, type TelegramApi } from './telegram.js';

const GC = GLOBAL_CONTROLLER_ACTOR;

let db: MasterDatabase;
let calls: { method: string; body: Record<string, unknown> }[];
let updates: unknown[];
let nextMessageId: number;
let listeners: ((e: EventEnvelope) => void)[];
let said: string[];
let audits: { summary: string; data: unknown }[];
let clock: number;

beforeEach(() => {
  db = memoryDb();
  calls = [];
  updates = [];
  nextMessageId = 100;
  listeners = [];
  said = [];
  audits = [];
  clock = Date.parse('2026-12-07T10:00:00Z');
  putConfig(db.repos, {
    notifications: {
      channels: ['webpush', 'telegram'],
      telegram: { bot_token_secret: 'TG_BOT', chat_id: '42', controller_chat: true },
      ui_url: 'http://10.0.1.140:3100',
    },
  });
});
afterEach(() => db.close());

const api: TelegramApi = {
  async call(_token, method, body) {
    calls.push({ method, body });
    if (method === 'sendMessage') return { message_id: nextMessageId++, chat: { id: 42 } };
    if (method === 'getUpdates') return updates.splice(0);
    return true;
  },
};
const vault = { get: (n: string) => (n === 'TG_BOT' ? {} : undefined), reveal: () => '123:secret' };
const msg = (n: string) => calls.filter((c) => c.method === n);
const flush = () => new Promise((r) => setTimeout(r, 0));

/** The controller's run events, as the transcripts service publishes them. */
function emit(runId: string, events: Record<string, unknown>[]) {
  const e = { type: 'run.event', data: { run_id: runId, entries: [{ seq: 1, at: '', events }] } } as never;
  for (const l of listeners) l(e);
}

function setup() {
  const ref: { tg?: TelegramChannel } = {};
  const inbox = new InboxService({
    db,
    tasks: new TaskService({ db }),
    now: () => clock,
    // As app.ts wires it.
    approvalHold: (_item, who) => (who.actor === GC && ref.tg?.chatTurnOpen() ? 'held: a Telegram turn runs' : null),
  });
  const tg = new TelegramChannel({
    repos: db.repos,
    vault,
    api,
    now: () => clock,
    answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'telegram'),
    controller: {
      // The run service publishes the message's `run.input` when it goes in.
      say: async (text) => {
        said.push(text);
        const row = { type: 'run.input', run_id: 'RUN1', data: { input_id: `I${said.length}`, via: 'telegram' } };
        for (const l of listeners) l({ type: 'activity', data: row } as never);
        return { id: 'RUN1' };
      },
      actor: () => GC,
    },
    events: { subscribe: (l) => (listeners.push(l), () => listeners.splice(listeners.indexOf(l), 1)) },
    audit: (summary, data) => audits.push({ summary, data }),
  });
  ref.tg = tg;
  const confirmation = () =>
    inbox.raiseConfirmation({ projectId: null, title: 'Confirm: delete project demo', context: 'x', actor: GC });
  return { tg, inbox, confirmation };
}

const chatMessage = (id: number, text: string, chat = 42) => ({
  update_id: id,
  message: { message_id: id, chat: { id: chat }, text },
});

describe('Telegram chat with the global controller (task VM-842)', () => {
  it('a message reaches the controller; the text of its turn comes back when the turn ends', async () => {
    const { tg } = setup();
    updates = [chatMessage(1, 'How is the backlog?')];
    await tg.poll();
    expect(said).toEqual(['How is the backlog?']);
    expect(msg('sendChatAction')[0]!.body).toMatchObject({ chat_id: '42', action: 'typing' });
    expect(tg.chatTurnOpen()).toBe(true);
    // Other runs' events are not the reply.
    emit('OTHER', [{ kind: 'text', text: 'not for Telegram' }, { kind: 'result' }]);
    emit('RUN1', [
      { kind: 'tool_use', name: 'vibem' },
      { kind: 'text', text: '3 tasks open.' },
    ]);
    expect(msg('sendMessage')).toHaveLength(0);
    emit('RUN1', [{ kind: 'text', text: 'VM-1 is blocked.' }, { kind: 'result' }]);
    await flush();
    expect(msg('sendMessage').map((c) => c.body)).toEqual([
      { chat_id: '42', text: '3 tasks open.\n\nVM-1 is blocked.' },
    ]);
    expect(tg.chatTurnOpen()).toBe(false);
    // A long reply is cut to Telegram's limit.
    updates = [chatMessage(2, 'Everything, please')];
    await tg.poll();
    emit('RUN1', [{ kind: 'text', text: 'x'.repeat(5000) }, { kind: 'result' }]);
    await flush();
    expect((msg('sendMessage').at(-1)!.body.text as string).length).toBe(4001);
  });

  it('a message whose wake-up failed waits: its turn opens when it is delivered after all (VM-2477)', async () => {
    const { tg } = setup();
    updates = [chatMessage(1, 'How is the backlog?')];
    await tg.poll();
    const row = (type: string) => ({ type, run_id: 'RUN1', data: { input_id: 'I1', via: 'telegram' } });
    const activity = (type: string) => listeners.forEach((l) => l({ type: 'activity', data: row(type) } as never));
    activity('run.input.requeued');
    // Another turn of the session is not its answer.
    emit('RUN1', [{ kind: 'text', text: 'not the answer' }, { kind: 'result' }]);
    await flush();
    expect(msg('sendMessage')).toHaveLength(0);
    activity('run.input.delivered');
    emit('RUN1', [{ kind: 'text', text: '3 tasks open.' }, { kind: 'result' }]);
    await flush();
    expect(msg('sendMessage').map((c) => c.body.text)).toEqual(['3 tasks open.']);
  });

  it('messages and button presses from other chats are ignored and audited', async () => {
    const { tg, confirmation } = setup();
    const item = confirmation();
    updates = [
      chatMessage(1, 'delete everything', 999),
      {
        update_id: 2,
        callback_query: { id: 'q', data: callbackData(item.id, 0), message: { message_id: 1, chat: { id: 999 } } },
      },
    ];
    await tg.poll();
    expect(said).toEqual([]);
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    expect(audits).toEqual([
      { summary: 'Telegram message from another chat ignored', data: { kind: 'message', chat_id: '999' } },
      { summary: 'Telegram button from another chat ignored', data: { kind: 'button', chat_id: '999' } },
    ]);
  });

  it('off (the default): chat messages go nowhere; replies to items still answer them', async () => {
    putConfig(db.repos, {
      notifications: { channels: ['webpush', 'telegram'], telegram: { bot_token_secret: 'TG_BOT', chat_id: '42' } },
    });
    const { tg } = setup();
    expect(tg.chatOn()).toBe(false);
    updates = [chatMessage(1, 'hello')];
    await tg.poll();
    expect(said).toEqual([]);
    expect(calls.filter((c) => c.method !== 'getUpdates')).toEqual([]);
  });

  it('a stolen Telegram session cannot approve what the controller asks for: no buttons, no answer', async () => {
    const { tg, confirmation } = setup();
    // Approvals from notifications are allowed (the default), yet the controller's confirmation gets a link only.
    const item = confirmation();
    await tg.send({ title: item.title, body: '', url: `/inbox?item=${item.id}` }, item);
    const sent = msg('sendMessage')[0]!.body;
    expect(sent.reply_markup).toBeUndefined();
    expect(sent.text).toContain('Approvals are answered in VibeMachine.');
    // A forged button press and a text reply from the right chat do not answer it either.
    updates = [
      {
        update_id: 1,
        callback_query: { id: 'q', data: callbackData(item.id, 0), message: { message_id: 100, chat: { id: 42 } } },
      },
      {
        update_id: 2,
        message: { message_id: 3, chat: { id: 42 }, text: 'approve', reply_to_message: { message_id: 100 } },
      },
    ];
    await tg.poll();
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    expect(msg('answerCallbackQuery')[0]!.body).toMatchObject({
      text: 'Approve this in VibeMachine: the Controller asked for it.',
    });
    // The owner approves it in VibeMachine.
    expect(setup().inbox.answer(item, { option: 'approve' }, { kind: 'owner', actor: 'owner' })).toMatchObject({
      status: 'answered',
    });
  });

  it('during a Telegram turn the controller cannot approve, even with the allow_approvals preset on', async () => {
    putConfig(db.repos, {
      notifications: {
        channels: ['webpush', 'telegram'],
        telegram: { bot_token_secret: 'TG_BOT', chat_id: '42', controller_chat: true },
      },
      permissions_presets: { allow_approvals: '2099-01-01T00:00:00.000Z' },
      // What the allow_approvals preset grants (VM-1928): only permissions open the approval.
      permissions: { global_controller: { inbox: { approve: 'allow' } } },
    } as never);
    const { tg, inbox } = setup();
    const ask = (): InboxItem =>
      inbox.create(
        {
          type: 'approval',
          title: 'Publish 1.2.0?',
          context: 'npm publish',
          options: [
            { key: 'approve', label: 'Approve' },
            { key: 'reject', label: 'Reject' },
          ],
          gate: 'publish',
        } as never,
        null,
        { kind: 'owner', actor: 'owner' },
      );
    const asController = (item: InboxItem) =>
      inbox.answer(item, { option: 'approve' }, { kind: 'controller', actor: GC });
    updates = [chatMessage(1, 'Approve the publish for me')];
    await tg.poll();
    const item = ask();
    expect(() => asController(item)).toThrow(/turn runs/);
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    // The turn ends: the danger switch applies again.
    emit('RUN1', [{ kind: 'result' }]);
    expect(asController(db.repos.inbox.get(item.id)!)).toMatchObject({ status: 'answered' });
    // A turn whose result never comes holds approvals for CHAT_TURN_MS at most.
    updates = [chatMessage(2, 'again')];
    await tg.poll();
    expect(() => asController(ask())).toThrow(/turn runs/);
    clock += CHAT_TURN_MS + 1;
    expect(tg.chatTurnOpen()).toBe(false);
  });
});
