/**
 * Web Push (task 86): VAPID key in the vault, owner subscriptions, test sends, and the notifier that pushes routed
 * events (an urgent inbox item, a failed run, a node going offline) with deep links; gone subscriptions are removed.
 */
import { createECDH, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { ANSWER_KEY_SECRET } from '../src/push/answer-links.js';
import { deviceLabel, VAPID_SECRET } from '../src/push/service.js';
import type { PushTransport } from '../src/push/webpush.js';
import { memoryDb } from './db.js';
import {
  fakeDiscord,
  fakeMatrix,
  fakeSlack,
  type FakeDiscord,
  type FakeMatrix,
  type FakeSlack,
} from './fake-chat-apis.js';

const DISCORD_TOKEN = 'push-test-webhook-token-not-real-0123456789'; // secret-scan: allow (fake)
const SLACK_BOT = 'xoxb-1-push-test-bot-token-not-real'; // secret-scan: allow (fake)
const MATRIX_TOKEN = 'push-test-matrix-token-not-real-01'; // secret-scan: allow (fake)
const SMTP_PASSWORD = 'push-test-smtp-password-not-real'; // secret-scan: allow (fake)
const HOOK_SECRET = 'push-test-webhook-secret-not-real-01'; // secret-scan: allow (fake)

const browserKeys = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
};

describe('web push API and notifier (task 86)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let controller: string;
  let sent: { url: string; headers: Record<string, string> }[];
  let status: (url: string) => number;
  let ntfySent: Record<string, unknown>[];
  let discord: FakeDiscord;
  let slack: FakeSlack;
  let matrix: FakeMatrix;
  let mails: { options: Record<string, unknown>; to: readonly string[]; message: string }[];
  let hooks: { url: string; headers: Headers; body: Record<string, unknown> }[];

  beforeEach(async () => {
    db = memoryDb();
    sent = [];
    ntfySent = [];
    discord = fakeDiscord({
      webhook: { id: '1300000000000000077', token: DISCORD_TOKEN, channel: '1300000000000000010' },
      bot: { token: 'bot-not-real', channel: '1300000000000000020' },
    });
    slack = fakeSlack({ webhook: 'PushTestWebhookNotReal01', bot: { token: SLACK_BOT, channel: 'C0VIBEMACH' } });
    matrix = fakeMatrix({
      url: 'https://matrix.example.com',
      token: MATRIX_TOKEN,
      room: '!room1:matrix.example.com',
      alias: '#vibem:matrix.example.com',
    });
    mails = [];
    hooks = [];
    status = () => 201;
    const transport: PushTransport = {
      post: async (url, headers) => {
        sent.push({ url, headers });
        return { status: status(url) };
      },
    };
    // Real time: no quiet hours, so nothing is held for the digest (task 87 has its own time-mocked tests).
    db.repos.config.put({ schedule: { quiet_hours: null } });
    const tokens = new TokenService({ repos: db.repos });
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    owner = tokens.create({ scope: 'owner' }).secret;
    controller = tokens.create({ scope: `controller:${p.id}` }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      pushTransport: transport,
      discordFetch: (url, init) => discord.fetch(url, init),
      slackFetch: (url, init) => slack.fetch(url, init),
      matrixFetch: (url, init) => matrix.fetch(url, init),
      smtpTransport: {
        send: async (options, env, build) => {
          mails.push({ options: { ...options }, to: env.to, message: build('<m1@mail.example.com>') });
          return { accepted: [...env.to], rejected: [], messageId: '<m1@mail.example.com>' };
        },
        verify: async () => ({ from: null, rcpt: [] }),
      },
      webhookFetch: async (url, init) => {
        hooks.push({
          url,
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return new Response(null, { status: 204 });
      },
      ntfyTransport: {
        publish: async (_server, body) => {
          ntfySent.push(body);
          return { status: 200, body: '' };
        },
      },
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const call = async (method: string, url: string, payload?: object, token = owner, ua?: string) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}`, ...(ua ? { 'user-agent': ua } : {}) },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  /** A built-in channel's own settings: its integration (VM-1693), added by the owner. */
  const addChannel = async (name: string, body: { url?: string; auth?: object; settings?: object }) => {
    const res = await call('POST', '/integrations', { name, provider: name, kinds: ['notify'], ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('owner subscribes, lists, tests and removes devices; controllers cannot; keys never leave the master', async () => {
    const key = await call('GET', '/push/key');
    expect(key.status).toBe(200);
    expect(Buffer.from(key.body.public_key as string, 'base64url')).toHaveLength(65);
    expect(db.repos.secrets.get(VAPID_SECRET)).toBeDefined();
    expect((await call('GET', '/push/key')).body.public_key).toBe(key.body.public_key); // stable
    expect((await call('GET', '/push/key', undefined, controller)).status).toBe(403);
    const ua = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
    const sub = await call(
      'POST',
      '/push/subscribe',
      { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: browserKeys() },
      owner,
      ua,
    );
    expect(sub.status).toBe(201);
    expect(sub.body).toMatchObject({ label: 'Android · Chrome', failures: 0 });
    expect(sub.body).not.toHaveProperty('keys');
    expect((await call('POST', '/push/subscribe', { endpoint: 'http://insecure/a', keys: browserKeys() })).status).toBe(
      400,
    );
    const list = await call('GET', '/push/subscriptions');
    expect((list.body.items as unknown[]).length).toBe(1);
    const test = await call('POST', '/push/test', {});
    expect(test.body).toMatchObject({ sent: 1, failed: 0, removed: 0 });
    expect(sent[0]!.url).toBe('https://fcm.googleapis.com/fcm/send/a');
    expect(sent[0]!.headers.authorization).toMatch(/^vapid t=.+, k=/);
    expect(db.repos.pushSubscriptions.get(sub.body.id as string)!.last_ok_at).not.toBeNull();
    // The vault refuses to overwrite the generated keys.
    expect((await call('POST', '/secrets', { name: VAPID_SECRET, value: 'x' })).status).toBe(409);
    expect((await call('DELETE', `/push/subscriptions/${sub.body.id as string}`)).status).toBe(200);
    expect((await call('DELETE', `/push/subscriptions/${sub.body.id as string}`)).status).toBe(404);
  });

  it('the generated keys are rotated by deleting them, never written by hand; deploy keys stay refused (VM-1248)', async () => {
    const first = (await call('GET', '/push/key')).body.public_key as string;
    const put = await call('POST', '/secrets', { name: VAPID_SECRET, value: 'x' });
    expect(put.status).toBe(409);
    // The message names a way that works.
    expect(JSON.stringify(put.body)).toContain('to rotate them, delete it (Settings › Secrets › Rotate)');
    expect((await call('PATCH', `/secrets/${VAPID_SECRET}`, { name: 'OTHER' })).status).toBe(409);
    expect((await call('DELETE', `/secrets/${VAPID_SECRET}`)).status).toBe(200);
    expect(db.repos.secrets.get(VAPID_SECRET)).toBeUndefined();
    // The running master does not keep the deleted keys: the next use generates new ones.
    const second = (await call('GET', '/push/key')).body.public_key as string;
    expect(second).not.toBe(first);
    expect(db.repos.secrets.get(VAPID_SECRET)).toBeDefined();
    expect((await call('DELETE', `/secrets/${ANSWER_KEY_SECRET}`)).status).toBe(404); // not generated yet: nothing to rotate
    const shop = db.repos.projects.resolve('shop')!;
    expect((await call('DELETE', `/secrets/VIBEM_DEPLOY_KEY_${shop.id}`)).status).toBe(409);
    // The key of a project that is not on this master belongs to nothing (VM-2458): here, none is stored.
    expect((await call('DELETE', '/secrets/VIBEM_DEPLOY_KEY_01M97Z0000000000000000000P')).status).toBe(404);
  });

  it('pushes routed events with deep links; unrouted ones stay quiet; gone subscriptions are removed', async () => {
    await call('POST', '/push/subscribe', { endpoint: 'https://push.example/one', keys: browserKeys() });
    await call('POST', '/push/subscribe', { endpoint: 'https://push.example/gone', keys: browserKeys() });
    status = (url) => (url.endsWith('/gone') ? 410 : 201);
    // An urgent question → inbox.blocking (routed by default), high urgency, deep link to the item.
    const item = await call('POST', '/inbox', {
      type: 'question',
      title: 'Pick a cache',
      context: 'Redis or memory?',
      urgency: 'urgent',
    });
    expect(item.status).toBe(201);
    await settle();
    expect(sent.map((s) => s.url).sort()).toEqual(['https://push.example/gone', 'https://push.example/one']);
    expect(sent[0]!.headers).toMatchObject({ urgency: 'high' });
    expect(db.repos.pushSubscriptions.list().map((s) => s.endpoint)).toEqual(['https://push.example/one']);
    // A non-blocking normal question → inbox.question, not routed by default.
    sent = [];
    await call('POST', '/inbox', { type: 'question', title: 'Nice to know', blocking: false });
    await settle();
    expect(sent).toEqual([]);
    // Routing it through the config makes it push.
    expect(
      (await call('PATCH', '/config', { notifications: { routes: { inbox_question: ['webpush'] } } })).status,
    ).toBe(200);
    await call('POST', '/inbox', { type: 'question', title: 'Now routed', blocking: false });
    await settle();
    expect(sent).toHaveLength(1);
  });

  it('the Telegram test says what is missing until the bot is set up (task 88)', async () => {
    const res = await call('POST', '/notifications/telegram/test');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, error: expect.stringMatching(/not set up/) });
    expect((await call('POST', '/notifications/telegram/test', undefined, controller)).status).toBe(403);
  });

  it('the public answer link of an ntfy button answers the item once without a login (task 289)', async () => {
    await addChannel('ntfy', { url: 'https://ntfy.sh', settings: { topic: 'vibem-test' } });
    const patch = await call('PATCH', '/config', {
      notifications: {
        channels: ['webpush', 'ntfy'],
        ui_url: 'http://vibem.lan:3100',
        routes: { inbox_blocking: ['ntfy'], inbox_question: ['ntfy'] },
      },
    });
    expect(patch.status).toBe(200);
    await call('POST', '/inbox', { type: 'question', title: 'Q', options: [{ key: 'a', label: 'A' }] });
    await settle();
    const action = (ntfySent[0]?.actions as { url: string }[] | undefined)?.[0];
    expect(action?.url).toMatch(/^http:\/\/vibem\.lan:3100\/api\/v1\/notifications\/answer\//);
    const path = new URL(action!.url).pathname;
    const anon = async () =>
      (await app.inject({ method: 'POST', url: path })).json() as { ok: boolean; message: string };
    expect(await anon()).toEqual({ ok: true, message: 'Answered: A' });
    expect(await anon()).toEqual({ ok: false, message: 'Already answered.' });
    expect((await app.inject({ method: 'POST', url: '/api/v1/notifications/answer/bad' })).json()).toMatchObject({
      ok: false,
    });
  });

  it('Discord (VM-839): routed items are posted with their options and link, test posts, the secret never leaves', async () => {
    expect((await call('POST', '/notifications/discord/test')).body).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Discord is not set up/),
    });
    const webhook = `https://discord.com/api/webhooks/1300000000000000077/${DISCORD_TOKEN}`;
    await addChannel('discord', { auth: { method: 'token', secret: { value: webhook } } });
    const patch = await call('PATCH', '/config', {
      notifications: {
        channels: ['webpush', 'discord'],
        ui_url: 'http://vibem.lan:3100',
        routes: { inbox_blocking: ['discord'], inbox_question: ['discord'] },
      },
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect(JSON.stringify((await call('GET', '/config')).body)).not.toContain(DISCORD_TOKEN);
    expect((await call('POST', '/notifications/discord/test')).body).toEqual({ ok: true, error: null });
    expect((await call('POST', '/notifications/discord/test', undefined, controller)).status).toBe(403);
    const item = await call('POST', '/inbox', {
      type: 'question',
      title: 'Pick a cache',
      options: [
        { key: 'a', label: 'Redis' },
        { key: 'b', label: 'Memory' },
      ],
    });
    await settle();
    expect(discord.sent).toHaveLength(2);
    const embed = (discord.sent[1]!.body.embeds as Record<string, unknown>[])[0]!;
    expect(embed).toMatchObject({
      title: expect.stringContaining('Pick a cache'),
      url: `http://vibem.lan:3100/inbox?item=${String(item.body.id)}`,
      description: expect.stringContaining('Options: Redis · Memory'),
    });
    expect(String(embed.description)).toContain('*Answer in VibeMachine (open the title).*');
    // Off → nothing more is posted.
    await call('PATCH', '/config', { notifications: { channels: ['webpush'] } });
    await call('POST', '/inbox', { type: 'question', title: 'Another', options: [{ key: 'a', label: 'A' }] });
    await settle();
    expect(discord.sent).toHaveLength(2);
  });

  it('Slack and Matrix (VM-840): routed items are posted with their options and link, test posts, secrets never leave', async () => {
    for (const ch of ['slack', 'matrix']) {
      expect((await call('POST', `/notifications/${ch}/test`)).body).toMatchObject({
        ok: false,
        error: expect.stringMatching(/not set up/),
      });
    }
    await addChannel('slack', {
      auth: { method: 'token', secret: { value: SLACK_BOT } },
      settings: { channel_id: 'C0VIBEMACH' },
    });
    await addChannel('matrix', {
      url: 'https://matrix.example.com',
      auth: { method: 'token', secret: { value: MATRIX_TOKEN } },
      settings: { room: '#vibem:matrix.example.com' },
    });
    const patch = await call('PATCH', '/config', {
      notifications: {
        channels: ['webpush', 'slack', 'matrix'],
        ui_url: 'http://vibem.lan:3100',
        routes: { inbox_question: ['slack', 'matrix'] },
      },
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    const cfg = JSON.stringify((await call('GET', '/config')).body);
    expect(cfg).not.toContain(SLACK_BOT);
    expect(cfg).not.toContain(MATRIX_TOKEN);
    expect((await call('POST', '/notifications/slack/test')).body).toEqual({ ok: true, error: null });
    expect((await call('POST', '/notifications/matrix/test')).body).toEqual({ ok: true, error: null });
    expect((await call('POST', '/notifications/slack/test', undefined, controller)).status).toBe(403);
    expect((await call('POST', '/notifications/matrix/test', undefined, controller)).status).toBe(403);
    const item = await call('POST', '/inbox', {
      type: 'question',
      title: 'Pick a cache',
      options: [
        { key: 'a', label: 'Redis' },
        { key: 'b', label: 'Memory' },
      ],
    });
    await settle();
    expect(slack.sent).toHaveLength(2);
    const blocks = JSON.stringify(slack.sent[1]!.body.blocks);
    expect(blocks).toContain(`<http://vibem.lan:3100/inbox?item=${String(item.body.id)}|Pick a cache>`);
    expect(blocks).toContain('Options: Redis · Memory'); // no app token: no buttons
    expect(blocks).not.toContain('"actions"');
    expect(matrix.sent).toHaveLength(2);
    expect(matrix.sent[1]).toMatchObject({
      room: '!room1:matrix.example.com',
      content: { msgtype: 'm.notice', body: expect.stringContaining('Options: Redis · Memory') },
    });
    expect(String(matrix.sent[1]!.content.formatted_body)).toContain(
      `<a href="http://vibem.lan:3100/inbox?item=${String(item.body.id)}">`,
    );
    // Off → nothing more is posted.
    await call('PATCH', '/config', { notifications: { channels: ['webpush'] } });
    await call('POST', '/inbox', { type: 'question', title: 'Another', options: [{ key: 'a', label: 'A' }] });
    await settle();
    expect(slack.sent).toHaveLength(2);
    expect(matrix.sent).toHaveLength(2);
  });

  it('Email and webhook (VM-841): routed items are delivered with options and link, tests send, secrets never leave', async () => {
    for (const ch of ['smtp', 'webhook']) {
      expect((await call('POST', `/notifications/${ch}/test`)).body).toMatchObject({
        ok: false,
        error: expect.stringMatching(/not set up/),
      });
    }
    await addChannel('smtp', {
      url: 'smtp://mail.example.com:2525',
      auth: { method: 'basic', username: 'mailer', secret: { value: SMTP_PASSWORD } },
      settings: { from: 'vibem@mail.example.com', to: ['owner@mail.example.com'] },
    });
    await addChannel('webhook', {
      url: 'https://hooks.example.com/vibem',
      auth: { method: 'token', secret: { value: HOOK_SECRET } },
    });
    const patch = await call('PATCH', '/config', {
      notifications: {
        channels: ['webpush', 'smtp', 'webhook'],
        ui_url: 'http://vibem.lan:3100',
        routes: { inbox_question: ['smtp', 'webhook'] },
      },
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    const cfg = JSON.stringify((await call('GET', '/config')).body);
    expect(cfg).not.toContain(SMTP_PASSWORD);
    expect(cfg).not.toContain(HOOK_SECRET);
    expect((await call('POST', '/notifications/smtp/test')).body).toEqual({ ok: true, error: null });
    expect((await call('POST', '/notifications/webhook/test')).body).toEqual({ ok: true, error: null });
    expect((await call('POST', '/notifications/smtp/test', undefined, controller)).status).toBe(403);
    expect(mails[0]!.options).toMatchObject({
      host: 'mail.example.com',
      port: 2525,
      security: 'starttls',
      username: 'mailer',
      password: SMTP_PASSWORD,
    });
    const item = await call('POST', '/inbox', {
      type: 'question',
      title: 'Pick a cache',
      options: [
        { key: 'a', label: 'Redis' },
        { key: 'b', label: 'Memory' },
      ],
    });
    await settle();
    expect(mails).toHaveLength(2);
    expect(mails[1]!.to).toEqual(['owner@mail.example.com']);
    expect(mails[1]!.message).toMatch(/^Subject: Pick a cache$/m);
    expect(hooks).toHaveLength(2);
    expect(hooks[1]!.url).toBe('https://hooks.example.com/vibem');
    expect(hooks[1]!.headers.get('x-vibemachine-signature')).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(hooks[1]!.body).toMatchObject({
      event: 'notification',
      title: expect.stringContaining('Pick a cache'),
      url: `http://vibem.lan:3100/inbox?item=${String(item.body.id)}`,
      options: [
        { id: 'a', label: 'Redis' },
        { id: 'b', label: 'Memory' },
      ],
    });
    await call('PATCH', '/config', { notifications: { channels: ['webpush'] } });
    await call('POST', '/inbox', { type: 'question', title: 'Another', options: [{ key: 'a', label: 'A' }] });
    await settle();
    expect(mails).toHaveLength(2);
    expect(hooks).toHaveLength(2);
  });

  it('labels devices from their user agent', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iOS · Safari');
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe(
      'Linux · Firefox',
    );
    expect(deviceLabel(null)).toBe('Browser');
  });
});
