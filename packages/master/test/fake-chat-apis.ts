/**
 * Fake Telegram Bot API, Discord API and Slack Web API for the notification adapter tests (tasks VM-838/839/840): the
 * calls the `telegram`, `discord` and `slack` adapters make, answering in the documented shapes (Bot API
 * `{ok, result | description}`; Discord REST v10 objects and `{message, code}` errors; Slack `{ok, error}` with HTTP
 * 200 and plain-text webhook answers). Synthetic fixtures are recorded from them; the live suites
 * (`VIBEM_IT_TELEGRAM_*`, `VIBEM_IT_DISCORD_*`, `VIBEM_IT_SLACK_*`) check the real services.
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

export interface FakeSlack {
  fetch: FetchLike;
  /** Messages posted (webhook: channel `webhook`; bot: the channel id). */
  sent: { channel: string; body: Record<string, unknown> }[];
  /** Bodies posted to interaction `response_url`s. */
  responses: { url: string; body: Record<string, unknown> }[];
  /** The Socket Mode URL `apps.connections.open` hands out. */
  socketUrl: string;
}

const text = (status: number, body: string) => Promise.resolve(new Response(body, { status }));

/**
 * A Slack workspace with one incoming webhook (`webhook`: the last path segment of its URL), one bot (`bot.token`,
 * scopes `bot.scopes`, member of `bot.channel` only; `bot.outside` exists but the bot is not in it) and one app-level
 * token (`app`). Web API errors are HTTP 200 `{ok: false, error}` like Slack's.
 */
export function fakeSlack(opts: {
  webhook: string;
  bot: { token: string; channel: string; outside?: string; scopes?: string };
  app?: string;
}): FakeSlack {
  const sent: FakeSlack['sent'] = [];
  const responses: FakeSlack['responses'] = [];
  const socketUrl = 'wss://wss-primary.slack.com/link/?ticket=fake-ticket-0001&app_id=A0FAKE01';
  const fetchFn: FetchLike = (url, init = {}) => {
    const u = new URL(url);
    const body =
      init.body && String(init.body).startsWith('{') ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (u.origin === 'https://hooks.slack.com') {
      if (u.pathname.startsWith('/actions/')) {
        responses.push({ url, body });
        return text(200, 'ok');
      }
      const m = /^\/services\/(T\w+)\/(B\w+)\/(\w+)$/.exec(u.pathname);
      if (!m) return text(404, 'no_service');
      if (m[3] !== opts.webhook) return text(403, 'invalid_token');
      if (!body.text && !body.blocks) return text(400, 'no_text');
      sent.push({ channel: 'webhook', body });
      return text(200, 'ok');
    }
    if (u.origin !== 'https://slack.com') return refused();
    const method = u.pathname.replace(/^\/api\//, '');
    const auth = new Headers(init.headers).get('authorization');
    if (method === 'apps.connections.open') {
      return auth === `Bearer ${opts.app ?? '-'}`
        ? json(200, { ok: true, url: socketUrl })
        : json(200, { ok: false, error: 'invalid_auth' });
    }
    if (auth !== `Bearer ${opts.bot.token}`) return json(200, { ok: false, error: 'invalid_auth' });
    const scopes = opts.bot.scopes ?? 'chat:write,channels:read';
    switch (method) {
      case 'auth.test':
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              url: 'https://vibem-contract.slack.com/',
              team: 'VibeMachine Contract',
              user: 'vibem-contract',
              team_id: 'T0CONTRACT',
              user_id: 'U0CONTRACT',
              bot_id: 'B0CONTRACT',
            }),
            { status: 200, headers: { 'content-type': 'application/json', 'x-oauth-scopes': scopes } },
          ),
        );
      case 'conversations.info': {
        const id = u.searchParams.get('channel');
        if (!scopes.split(',').includes('channels:read'))
          return json(200, { ok: false, error: 'missing_scope', needed: 'channels:read' });
        if (id === opts.bot.channel)
          return json(200, { ok: true, channel: { id, name: 'vibemachine', is_member: true, is_archived: false } });
        if (id && id === opts.bot.outside)
          return json(200, { ok: true, channel: { id, name: 'elsewhere', is_member: false, is_archived: false } });
        return json(200, { ok: false, error: 'channel_not_found' });
      }
      case 'chat.postMessage': {
        if (body.channel !== opts.bot.channel) {
          return json(200, {
            ok: false,
            error: body.channel === opts.bot.outside ? 'not_in_channel' : 'channel_not_found',
          });
        }
        sent.push({ channel: String(body.channel), body });
        const ts = `1796600000.${String(100000 + sent.length)}`;
        return json(200, {
          ok: true,
          channel: body.channel,
          ts,
          message: {
            type: 'message',
            subtype: 'bot_message',
            text: body.text,
            blocks: body.blocks,
            bot_id: 'B0CONTRACT',
            ts,
          },
        });
      }
      default:
        return json(200, { ok: false, error: 'unknown_method' });
    }
  };
  return { fetch: fetchFn, sent, responses, socketUrl };
}

export interface FakeMatrix {
  fetch: FetchLike;
  /** Events sent into rooms. */
  sent: { room: string; content: Record<string, unknown> }[];
}

/**
 * A Matrix homeserver at `url` where the account with `token` has joined `room` (an id `!…`) known by `alias`. The
 * contract suite runs against a real Conduit; this fake serves the master-level tests.
 */
export function fakeMatrix(opts: { url: string; token: string; room: string; alias: string }): FakeMatrix {
  const sent: FakeMatrix['sent'] = [];
  const fetchFn: FetchLike = (url, init = {}) => {
    if (!url.startsWith(opts.url)) return refused();
    const path = new URL(url).pathname;
    if (path === '/_matrix/client/versions') return json(200, { versions: ['v1.5'] });
    if (new Headers(init.headers).get('authorization') !== `Bearer ${opts.token}`) {
      return json(401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Unknown access token.' });
    }
    if (path === '/_matrix/client/v3/account/whoami') return json(200, { user_id: '@vibem-bot:matrix.example.com' });
    if (path === '/_matrix/client/v3/joined_rooms') return json(200, { joined_rooms: [opts.room] });
    const dir = /^\/_matrix\/client\/v3\/directory\/room\/(.+)$/.exec(path);
    if (dir) {
      return decodeURIComponent(dir[1]!) === opts.alias
        ? json(200, { room_id: opts.room, servers: ['matrix.example.com'] })
        : json(404, { errcode: 'M_NOT_FOUND', error: 'Room alias not found.' });
    }
    const send = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/m\.room\.message\/[^/]+$/.exec(path);
    if (send && init.method === 'PUT') {
      const room = decodeURIComponent(send[1]!);
      if (room !== opts.room) return json(403, { errcode: 'M_FORBIDDEN', error: 'User not in room.' });
      sent.push({ room, content: JSON.parse(String(init.body)) as Record<string, unknown> });
      return json(200, { event_id: `$event${sent.length}` });
    }
    return json(404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' });
  };
  return { fetch: fetchFn, sent };
}
