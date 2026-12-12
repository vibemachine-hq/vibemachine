/**
 * Telegram channel (task 88) against a fake Bot API: an inbox item goes out with one button per option; pressing one
 * answers the item (once), a text reply to the message answers it with the text, other chats are ignored, approvals
 * get no buttons and cannot be answered from Telegram.
 */
import type { InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putConfig } from '../../test/notify-rows.js';
import type { MasterDatabase } from '../db/index.js';
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';
import { callbackData, TelegramChannel, type TelegramApi } from './telegram.js';

let db: MasterDatabase;
let calls: { method: string; body: Record<string, unknown> }[];
let updates: unknown[];
let nextMessageId: number;

beforeEach(() => {
  db = memoryDb();
  calls = [];
  updates = [];
  nextMessageId = 100;
  putConfig(db.repos, {
    notifications: {
      channels: ['webpush', 'telegram'],
      telegram: { bot_token_secret: 'TG_BOT', chat_id: '42' },
      ui_url: 'http://10.0.1.140:3100',
    },
  });
});
afterEach(() => db.close());

const api: TelegramApi = {
  async call(token, method, body) {
    expect(token).toBe('123:secret');
    calls.push({ method, body });
    if (method === 'sendMessage') return { message_id: nextMessageId++, chat: { id: 42 } };
    if (method === 'getUpdates') return updates.splice(0);
    return true;
  },
};
const vault = { get: (n: string) => (n === 'TG_BOT' ? {} : undefined), reveal: () => '123:secret' };

function setup() {
  const inbox = new InboxService({ db, tasks: new TaskService({ db }) });
  const tg = new TelegramChannel({
    repos: db.repos,
    vault,
    api,
    answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }),
  });
  const ask = (type: 'question' | 'approval' = 'question') =>
    inbox.create(
      {
        type,
        title: 'Pick a cache',
        context: 'Redis <or> memory?',
        options: [
          { key: 'redis', label: 'Redis' },
          { key: 'mem', label: 'In-memory' },
        ],
        ...(type === 'approval' ? { gate: 'publish' } : {}),
      } as never,
      null,
      { kind: 'owner', actor: 'owner' },
    );
  return { tg, ask };
}

const msg = (n: string) => calls.filter((c) => c.method === n);

describe('Telegram channel (task 88)', () => {
  it('sends an item with option buttons and a link; a button press answers it once', async () => {
    const { tg, ask } = setup();
    const item = ask();
    await tg.send({ title: 'Pick a cache', body: 'Redis <or> memory?', url: `/inbox?item=${item.id}` }, item);
    const sent = msg('sendMessage')[0]!.body;
    expect(sent).toMatchObject({ chat_id: '42', parse_mode: 'HTML' });
    expect(sent.text).toContain('<b>Pick a cache</b>');
    expect(sent.text).toContain('Redis &lt;or&gt; memory?');
    expect(sent.text).toContain(`href="http://10.0.1.140:3100/inbox?item=${item.id}"`);
    expect(sent.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: 'Redis', callback_data: callbackData(item.id, 0) }],
        [{ text: 'In-memory', callback_data: callbackData(item.id, 1) }],
      ],
    });
    const press = (id: string) => ({
      update_id: Number(id),
      callback_query: { id, data: callbackData(item.id, 1), message: { message_id: 100, chat: { id: 42 } } },
    });
    updates = [press('1')];
    expect(await tg.poll()).toBe(1);
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'answered', answer: { option: 'mem', by: 'owner' } });
    expect(msg('answerCallbackQuery')[0]!.body).toMatchObject({ text: 'Answered: In-memory' });
    expect(msg('editMessageReplyMarkup')).toHaveLength(1);
    // Pressing again (a stale button) does not answer twice.
    updates = [press('2')];
    await tg.poll();
    expect(msg('answerCallbackQuery')[1]!.body).toMatchObject({ text: 'Already answered.' });
    // The next poll confirms what was handled (offset).
    await tg.poll();
    expect(msg('getUpdates').at(-1)!.body).toMatchObject({ offset: 3 });
  });

  it('a text reply to the message answers with the text; other chats and unrelated messages are ignored', async () => {
    const { tg, ask } = setup();
    const item = ask();
    await tg.send({ title: 't', body: '', url: '/inbox' }, item);
    updates = [
      {
        update_id: 5,
        message: { message_id: 7, chat: { id: 999 }, text: 'hijack', reply_to_message: { message_id: 100 } },
      },
      { update_id: 6, message: { message_id: 8, chat: { id: 42 }, text: 'no reply-to' } },
      {
        update_id: 7,
        message: {
          message_id: 9,
          chat: { id: 42 },
          text: 'Redis, but only for sessions',
          reply_to_message: { message_id: 100 },
        },
      },
    ];
    await tg.poll();
    expect(db.repos.inbox.get(item.id)).toMatchObject({
      status: 'answered',
      answer: { option: null, text: 'Redis, but only for sessions' },
    });
    expect(msg('sendMessage').at(-1)!.body).toMatchObject({ text: '✓ Answered.', reply_to_message_id: 9 });
    // A press from another chat is refused.
    const other = ask();
    updates = [
      {
        update_id: 8,
        callback_query: { id: 'x', data: callbackData(other.id, 0), message: { message_id: 1, chat: { id: 999 } } },
      },
    ];
    await tg.poll();
    expect(db.repos.inbox.get(other.id)!.status).toBe('open');
  });

  it('approvals get buttons by default (task 488), answer by button only; off for Telegram: link only', async () => {
    const { tg, ask } = setup();
    const item = ask('approval');
    await tg.send({ title: 'Deploy?', body: '', url: '/inbox' }, item as InboxItem);
    const first = msg('sendMessage')[0]!.body as { reply_markup?: unknown; text: string };
    expect(first.reply_markup).toBeDefined();
    expect(first.text).toContain('Tap an option to answer.');
    // A text reply is not an approval answer (an owner review would count it as the default).
    updates = [
      {
        update_id: 1,
        message: { message_id: 7, chat: { id: 42 }, text: 'sure', reply_to_message: { message_id: 100 } },
      },
    ];
    await tg.poll();
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    expect(msg('sendMessage').at(-1)!.body.text).toBe('Answer an approval with its buttons.');
    // Turned off for Telegram: no buttons, and a button sent earlier no longer answers.
    putConfig(db.repos, {
      notifications: {
        channels: ['webpush', 'telegram'],
        telegram: { bot_token_secret: 'TG_BOT', chat_id: '42' },
        ui_url: 'http://10.0.1.140:3100',
        allow_approvals_channels: { telegram: false },
      },
    });
    await tg.send({ title: 'Deploy?', body: '', url: '/inbox' }, item as InboxItem);
    expect(msg('sendMessage').at(-1)!.body).not.toHaveProperty('reply_markup');
    expect(msg('sendMessage').at(-1)!.body.text).toContain('Approvals are answered in VibeMachine.');
    const press = () => [
      {
        update_id: 2,
        callback_query: { id: 'q', data: callbackData(item.id, 0), message: { message_id: 100, chat: { id: 42 } } },
      },
    ];
    updates = press();
    await tg.poll();
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    // Global switch off, Telegram override on: the override wins and the button answers.
    putConfig(db.repos, {
      notifications: {
        channels: ['webpush', 'telegram'],
        telegram: { bot_token_secret: 'TG_BOT', chat_id: '42' },
        ui_url: 'http://10.0.1.140:3100',
        allow_approvals: false,
        allow_approvals_channels: { telegram: true },
      },
    });
    updates = press();
    await tg.poll();
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'answered', answer: { option: 'redis' } });
  });

  it('is off until enabled and set up; the test message says why', async () => {
    putConfig(db.repos, { notifications: { channels: ['webpush'] } });
    const { tg } = setup();
    expect(tg.configured()).toBeNull();
    expect(await tg.test()).toMatchObject({ ok: false });
    expect(await tg.poll()).toBe(0);
    expect(calls).toEqual([]);
  });
});
