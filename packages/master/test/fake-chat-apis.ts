/**
 * Fake Telegram Bot API and Discord API for the notification adapter tests (tasks VM-838/839): the calls the
 * `telegram` and `discord` adapters make, answering in the documented shapes (Bot API `{ok, result | description}`;
 * Discord REST v10 objects and `{message, code}` errors). Synthetic fixtures are recorded from them until the live
 * suites (`VIBEM_IT_TELEGRAM_*`, `VIBEM_IT_DISCORD_*`) re-record against the real services.
 */
import type { FetchLike } from '../src/git/fetch.js';

const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const refused = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));

/** Telegram's HTML → plain text with entities: the tags go, the entities are unescaped. */
const unhtml = (t: string) =>
  t
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

export interface FakeTelegram {
  fetch: FetchLike;
  /** The sendMessage bodies the bot received. */
  sent: { chat_id: string; text: string; reply_markup?: { inline_keyboard: { text: string }[][] } }[];
}

/** A bot `token` in chat `chat` only; other tokens are 401, other chats 400 "chat not found". */
export function fakeTelegram(token: string, chat: string): FakeTelegram {
  const sent: FakeTelegram['sent'] = [];
  const fetchFn: FetchLike = (url, init = {}) => {
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!m) return refused();
    if (m[1] !== token) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
    const notInChat = () => json(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
    switch (m[2]) {
      case 'getMe':
        return json(200, {
          ok: true,
          result: { id: 7000001, is_bot: true, first_name: 'VibeMachine', username: 'vibem_contract_bot' },
        });
      case 'getChat':
        return String(body.chat_id) === chat
          ? json(200, { ok: true, result: { id: Number(chat), type: 'private', first_name: 'Owner' } })
          : notInChat();
      case 'sendMessage': {
        if (String(body.chat_id) !== chat) return notInChat();
        sent.push(body as FakeTelegram['sent'][number]);
        return json(200, {
          ok: true,
          result: {
            message_id: 100 + sent.length,
            date: 1796600000,
            chat: { id: Number(chat), type: 'private' },
            text: unhtml(String(body.text ?? '')),
            ...(body.reply_markup ? { reply_markup: body.reply_markup } : {}),
          },
        });
      }
      default:
        return json(404, { ok: false, error_code: 404, description: 'Not Found' });
    }
  };
  return { fetch: fetchFn, sent };
}

export interface FakeDiscord {
  fetch: FetchLike;
  /** Messages posted (webhook and bot). */
  sent: { channel: string; body: Record<string, unknown> }[];
}

/**
 * A Discord with one webhook (`webhook.id`/`webhook.token`, in channel `webhook.channel`) and one bot (`bot.token`)
 * that sees `bot.channel` only.
 */
export function fakeDiscord(opts: {
  webhook: { id: string; token: string; channel: string };
  bot: { token: string; channel: string };
}): FakeDiscord {
  const sent: FakeDiscord['sent'] = [];
  const message = (channel: string, body: Record<string, unknown>, webhookId?: string) => {
    sent.push({ channel, body });
    return json(200, {
      id: String(1300000000000000000n + BigInt(sent.length)),
      type: 0,
      channel_id: channel,
      content: '',
      embeds: ((body.embeds as Record<string, unknown>[] | undefined) ?? []).map((e) => ({ type: 'rich', ...e })),
      timestamp: '2026-12-07T12:00:00.000000+00:00',
      ...(webhookId ? { webhook_id: webhookId } : {}),
    });
  };
  const fetchFn: FetchLike = (url, init = {}) => {
    const u = new URL(url);
    if (u.origin !== 'https://discord.com') return refused();
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    let m = /^\/api\/v10\/webhooks\/(\d+)\/([\w-]+)$/.exec(u.pathname);
    if (m) {
      if (m[1] !== opts.webhook.id) return json(404, { message: 'Unknown Webhook', code: 10015 });
      if (m[2] !== opts.webhook.token) return json(401, { message: 'Invalid Webhook Token', code: 50027 });
      if (method === 'GET') {
        return json(200, {
          id: opts.webhook.id,
          type: 1,
          name: 'VibeMachine',
          channel_id: opts.webhook.channel,
          guild_id: '1100000000000000001',
          token: opts.webhook.token,
        });
      }
      return message(opts.webhook.channel, body, opts.webhook.id);
    }
    const auth = new Headers(init.headers).get('authorization');
    if (auth !== `Bot ${opts.bot.token}`) return json(401, { message: '401: Unauthorized', code: 0 });
    if (u.pathname === '/api/v10/users/@me') {
      return json(200, { id: '1200000000000000001', username: 'vibem-contract', bot: true });
    }
    m = /^\/api\/v10\/channels\/(\d+)(\/messages)?$/.exec(u.pathname);
    if (!m) return json(404, { message: '404: Not Found', code: 0 });
    if (m[1] !== opts.bot.channel) return json(403, { message: 'Missing Access', code: 50001 });
    if (!m[2]) return json(200, { id: m[1], type: 0, name: 'vibemachine', guild_id: '1100000000000000001' });
    return message(m[1], body);
  };
  return { fetch: fetchFn, sent };
}
