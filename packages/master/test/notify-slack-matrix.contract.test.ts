// The `slack` and `matrix` notification adapters (task VM-840) on the adapter contract (SPEC §17.44.9) and the notify
// facet contract:
//  - Slack in the normal gate on synthetic fixtures (fixtures/integrations/slack-*.json) recorded from the fake Slack
//    in test/fake-chat-apis.ts (`VIBEM_FIXTURES_RECORD=1 pnpm vitest run
//    packages/master/test/notify-slack-matrix.contract.test.ts`); live with the owner's test workspace (an owner check,
//    never the gate; checks, does not record): VIBEM_IT_SLACK_WEBHOOK_URL [+ VIBEM_IT_SLACK_BOT_TOKEN +
//    VIBEM_IT_SLACK_CHANNEL [+ VIBEM_IT_SLACK_APP_TOKEN]].
//  - Matrix in the normal gate on fixtures recorded against a real Conduit, and live against the throwaway Conduit of
//    the integration test kit (registers two users, creates two rooms by alias):
//      [VIBEM_FIXTURES_RECORD=1] node scripts/it-services.mjs run conduit -- \
//        pnpm vitest run packages/master/test/notify-slack-matrix.contract.test.ts
// Scenarios: ok = the bot in its channel / the account in its room; missing_scopes = a channel the bot is not in / a
// room the account has not joined; unauthorized = a wrong token; unreachable = refused.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig, NotificationChannel } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { MatrixIntegrationAdapter, matrixContent } from '../src/integrations/notify-matrix.js';
import { escapeSlack, slackMessage, slackTarget, SlackIntegrationAdapter } from '../src/integrations/notify-slack.js';
import { fakeSlack } from './fake-chat-apis.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeNotifyFacetContract, type ReceivedNotification } from './notify-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (name: string) => join(FIXTURES, `${name}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized', 'notify'] as const;

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

/** A fetch that keeps what the provider echoed back for every successful post (the stored message). */
function echoes(fetchFn: FetchLike, pick: (url: string, body: unknown) => ReceivedNotification | null) {
  const got: ReceivedNotification[] = [];
  const f: FetchLike = async (url, init) => {
    const res = await fetchFn(url, init);
    if (res.ok && init.method === 'POST') {
      const r = pick(
        url,
        await res
          .clone()
          .json()
          .catch(() => null),
      );
      if (r) got.push(r);
    }
    return res;
  };
  return { fetch: f, received: () => Promise.resolve([...got]) };
}

// ── Slack ───────────────────────────────────────────────────────────────────

const SL = {
  webhook: 'ReplayWebhookSecretNotReal0001', // secret-scan: allow (fake)
  bot: 'xoxb-0000000000-replay-bot-token-not-real', // secret-scan: allow (fake)
  app: 'xapp-1-A0FAKE01-replay-app-token-not-real', // secret-scan: allow (fake)
  wrong: 'xoxb-0000000000-wrong-bot-token-not-real', // secret-scan: allow (fake)
  channel: 'C0VIBEMACH',
  outside: 'C0ELSEWHER',
};
const slWebhookUrl = (secret: string) => `https://hooks.slack.com/services/T0CONTRACT/B0WEBHOOK1/${secret}`;
const slKinds = { name: 'slack', kinds: ['notify'] as const };
const slBot = (token: string, channel: string, app?: string): IntegrationConfig =>
  contractConfig(slKinds, token, {
    url: null,
    settings: { channel_id: channel },
    auth: { extra: app ? { app_token: app } : {} },
  });
const slWebhook = (url: string): IntegrationConfig => contractConfig(slKinds, url, { url: null });
const slFake = () =>
  fakeSlack({ webhook: SL.webhook, bot: { token: SL.bot, channel: SL.channel, outside: SL.outside }, app: SL.app });

/** Slack's mrkdwn back to text (what a reader sees). */
const unslack = (t: string) =>
  t
    .replace(/<[^|>]+\|([^>]+)>/g, '$1')
    .replace(/[*_]/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const slEcho = (url: string, body: unknown): ReceivedNotification | null => {
  if (!url.endsWith('/chat.postMessage') || (body as { ok?: unknown } | null)?.ok !== true) return null;
  const blocks =
    (
      body as {
        message?: {
          blocks?: { type: string; text?: { text: string }; elements?: { text?: { text: string } | string }[] }[];
        };
      } | null
    )?.message?.blocks ?? [];
  const sections = blocks.filter((b) => b.type === 'section').map((b) => unslack(b.text?.text ?? ''));
  const actions = blocks
    .filter((b) => b.type === 'actions')
    .flatMap((b) => b.elements ?? [])
    .map((e) => (typeof e.text === 'object' ? e.text.text : ''));
  return { title: sections[0] ?? '', body: sections.slice(1).join('\n'), actions };
};

/** Replays the fixture, or records it from the fake (`VIBEM_FIXTURES_RECORD=1`). */
function slackFixture(name: string, secrets: Record<string, string>) {
  if (recording()) {
    const rec = recordingFetch(slFake().fetch, {
      secrets,
      source: 'synthetic (test/fake-chat-apis.ts fakeSlack); live suites check',
    });
    return { fetch: rec.fetch, done: () => rec.save(fixture(name)) };
  }
  const replay = replayFetch(fixture(name), { secrets });
  return { fetch: replay.fetch, done: replay.done };
}

describeIntegrationAdapterContract('slack on Slack API fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return { adapter: new SlackIntegrationAdapter({ fetch: refused }), config: slBot(SL.bot, SL.channel, SL.app) };
    }
    // ok: the bot with the app token; missing_scopes: a channel the bot is not in; unauthorized: a wrong bot token.
    const f = slackFixture(`slack-${scenario}`, { bot: SL.bot, app: SL.app, wrong: SL.wrong });
    const config =
      scenario === 'ok'
        ? slBot(SL.bot, SL.channel, SL.app)
        : scenario === 'missing_scopes'
          ? slBot(SL.bot, SL.outside)
          : slBot(SL.wrong, SL.channel);
    return {
      adapter: new SlackIntegrationAdapter({ fetch: f.fetch }),
      config,
      ...(scenario === 'missing_scopes' ? { missing: { capability: 'send', scopes: [`member:${SL.outside}`] } } : {}),
      done: f.done,
    };
  },
});

describeNotifyFacetContract('slack bot on Slack API fixtures', () => {
  const f = slackFixture('slack-notify', { bot: SL.bot, wrong: SL.wrong });
  const e = echoes(f.fetch, slEcho);
  const adapter = new SlackIntegrationAdapter({ fetch: e.fetch });
  return {
    channel: adapter.facets.notify(slBot(SL.bot, SL.channel)),
    rejected: adapter.facets.notify(slBot(SL.wrong, SL.channel)),
    received: e.received,
    secrets: [SL.bot, SL.wrong],
    done: f.done,
  };
});

describeNotifyFacetContract('slack webhook on a fake Slack', () => {
  const api = slFake();
  const received = () =>
    Promise.resolve(api.sent.map((s) => slEcho('/chat.postMessage', { ok: true, message: s.body })!));
  const adapter = new SlackIntegrationAdapter({ fetch: api.fetch });
  return {
    channel: adapter.facets.notify(slWebhook(slWebhookUrl(SL.webhook))),
    rejected: adapter.facets.notify(slWebhook(slWebhookUrl('WrongWebhookSecretNotReal01'))),
    received,
    secrets: [SL.webhook, slWebhookUrl(SL.webhook)],
  };
});

describe('slack adapter (VM-840)', () => {
  it('the fixtures exist (record them with VIBEM_FIXTURES_RECORD=1)', () => {
    for (const s of RECORDED) expect(existsSync(fixture(`slack-${s}`)), `slack-${s}`).toBe(true);
    for (const s of RECORDED) expect(existsSync(fixture(`matrix-${s}`)), `matrix-${s}`).toBe(true);
  });

  it('targets: a webhook URL, a bot with a channel; anything else is a clear error', () => {
    expect(slackTarget({ auth: { secret: slWebhookUrl(SL.webhook) } as never, settings: {} })).toEqual({
      mode: 'webhook',
      url: slWebhookUrl(SL.webhook),
    });
    expect(slackTarget({ auth: { secret: SL.bot } as never, settings: { channel_id: SL.channel } })).toEqual({
      mode: 'bot',
      token: SL.bot,
      channel: SL.channel,
    });
    expect(slackTarget({ auth: { secret: SL.bot } as never, settings: { channel_id: '#general' } })).toMatchObject({
      error: expect.stringMatching(/channel id/),
    });
    expect(slackTarget({ auth: { secret: SL.bot } as never, settings: {} })).toMatchObject({
      error: expect.stringMatching(/webhook URL/),
    });
    expect(slackTarget({ auth: { secret: null } as never, settings: {} })).toMatchObject({
      error: expect.stringMatching(/not set up/),
    });
  });

  it('Block Kit: a linked bold title, escaped body and notes, one button per action; no mention or link gets through', () => {
    const m = slackMessage({
      key: 'k',
      title: 'Pick a <cache> | now',
      body: 'Redis or memory? <!channel> & <https://evil.example.com|click>',
      urgency: 'high',
      url: 'https://vibemachine.example.com/inbox?item=k',
      notes: ['Tap an option to answer.'],
      actions: [
        { id: 'a:01M9ITEM00000000000000000A:0', label: 'Redis' },
        { id: 'a:01M9ITEM00000000000000000A:1', label: 'Memory' },
      ],
    });
    expect(m.text).toBe('Pick a <cache> | now');
    expect(m.blocks).toEqual([
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: ':rotating_light: *<https://vibemachine.example.com/inbox?item=k|Pick a &lt;cache&gt; ¦ now>*',
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: 'Redis or memory? &lt;!channel&gt; &amp; &lt;https://evil.example.com|click&gt;',
        },
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '_Tap an option to answer._' }] },
      {
        type: 'actions',
        block_id: 'vibem_answers',
        elements: [
          {
            type: 'button',
            action_id: 'vibem_answer_0',
            text: { type: 'plain_text', text: 'Redis', emoji: true },
            value: 'a:01M9ITEM00000000000000000A:0',
          },
          {
            type: 'button',
            action_id: 'vibem_answer_1',
            text: { type: 'plain_text', text: 'Memory', emoji: true },
            value: 'a:01M9ITEM00000000000000000A:1',
          },
        ],
      },
    ]);
    expect(escapeSlack('a&b<c>')).toBe('a&amp;b&lt;c&gt;');
  });

  it('test: identity, buttons with the app token, none without; chat:write missing; webhook test posts nothing', async () => {
    const api = slFake();
    const a = new SlackIntegrationAdapter({ fetch: api.fetch });
    const ok = await a.test(slBot(SL.bot, SL.channel, SL.app));
    expect(ok).toMatchObject({ ok: true, identity: 'bot vibem-contract in VibeMachine Contract' });
    expect(ok.capabilities.find((c) => c.name === 'actions')).toMatchObject({ ok: true });
    const noApp = await a.test(slBot(SL.bot, SL.channel));
    expect(noApp.capabilities.find((c) => c.name === 'actions')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/no app token/),
    });
    const badApp = await a.test(slBot(SL.bot, SL.channel, 'xapp-1-wrong-not-real'));
    expect(badApp.capabilities.find((c) => c.name === 'actions')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/invalid_auth/),
    });
    const noScope = await new SlackIntegrationAdapter({
      fetch: fakeSlack({ webhook: SL.webhook, bot: { token: SL.bot, channel: SL.channel, scopes: 'channels:read' } })
        .fetch,
    }).test(slBot(SL.bot, SL.channel));
    expect(noScope.capabilities.find((c) => c.name === 'send')).toMatchObject({
      ok: false,
      missing_scopes: ['chat:write'],
    });
    const assumed = await new SlackIntegrationAdapter({
      fetch: fakeSlack({ webhook: SL.webhook, bot: { token: SL.bot, channel: SL.channel, scopes: 'chat:write' } })
        .fetch,
    }).test(slBot(SL.bot, SL.channel));
    expect(assumed.capabilities.find((c) => c.name === 'send')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/assumed/),
    });
    // The webhook: alive (400 no_text, nothing posted) and revoked (403).
    expect(await a.test(slWebhook(slWebhookUrl(SL.webhook)))).toMatchObject({ ok: true, identity: 'webhook' });
    expect(api.sent).toHaveLength(0);
    const gone = await a.health(slWebhook(slWebhookUrl('WrongWebhookSecretNotReal01')));
    expect(gone).toMatchObject({ ok: false, revoked: true });
    expect(JSON.stringify(gone)).not.toContain('WrongWebhookSecretNotReal01');
  });

  it('send errors carry Slack’s code, never the token or the webhook URL', async () => {
    const api = slFake();
    const a = new SlackIntegrationAdapter({ fetch: api.fetch });
    const send = (c: NotificationChannel) =>
      c.send({ key: 'k', title: 't', body: '', urgency: 'low' }).catch((e: Error) => e);
    const e1 = await send(a.facets.notify(slBot(SL.bot, SL.outside)));
    expect(String(e1)).toMatch(/Slack answered 200: not_in_channel/);
    const e2 = await send(a.facets.notify(slWebhook(slWebhookUrl('WrongWebhookSecretNotReal01'))));
    expect(String(e2)).toMatch(/Slack answered 403: invalid_token/);
    expect(String(e2)).not.toContain('WrongWebhookSecretNotReal01');
    const r = await a.facets.notify(slBot(SL.bot, SL.channel)).send({ key: 'k', title: 't', body: '', urgency: 'low' });
    expect(r).toEqual({ delivered: 1, failed: 0, refs: ['1796600000.100001'] });
    expect(api.sent[0]!.body).toMatchObject({ channel: SL.channel, unfurl_links: false, unfurl_media: false });
  });
});

const LIVE_SL_WEBHOOK = process.env.VIBEM_IT_SLACK_WEBHOOK_URL; // secret-scan: allow (env reference)
const LIVE_SL_BOT = process.env.VIBEM_IT_SLACK_BOT_TOKEN; // secret-scan: allow (env reference)
const LIVE_SL_CHANNEL = process.env.VIBEM_IT_SLACK_CHANNEL;
const LIVE_SL_APP = process.env.VIBEM_IT_SLACK_APP_TOKEN; // secret-scan: allow (env reference)
if (LIVE_SL_WEBHOOK) {
  const wrongHook = LIVE_SL_WEBHOOK.replace(/\/[A-Za-z0-9]+$/, '/WrongWebhookSecretNotReal01');
  describeIntegrationAdapterContract('slack live (the owner’s test workspace)', {
    setup(scenario: ContractScenario) {
      const live = new SlackIntegrationAdapter();
      const ok =
        LIVE_SL_BOT && LIVE_SL_CHANNEL ? slBot(LIVE_SL_BOT, LIVE_SL_CHANNEL, LIVE_SL_APP) : slWebhook(LIVE_SL_WEBHOOK);
      switch (scenario) {
        case 'ok':
          return { adapter: live, config: ok };
        case 'missing_scopes':
          return LIVE_SL_BOT
            ? {
                adapter: live,
                config: slBot(LIVE_SL_BOT, 'C0NOTMEMBER'),
                missing: { capability: 'send', scopes: ['member:C0NOTMEMBER'] },
              }
            : null;
        case 'unauthorized':
          return { adapter: live, config: slWebhook(wrongHook) };
        case 'unreachable':
          return { adapter: new SlackIntegrationAdapter({ fetch: refused }), config: ok };
      }
    },
  });
  if (LIVE_SL_BOT && LIVE_SL_CHANNEL) {
    describeNotifyFacetContract('slack bot live', () => {
      const e = echoes((url, init) => fetch(url, init), slEcho);
      const adapter = new SlackIntegrationAdapter({ fetch: e.fetch });
      return {
        channel: adapter.facets.notify(slBot(LIVE_SL_BOT, LIVE_SL_CHANNEL)),
        rejected: adapter.facets.notify(slBot(SL.wrong, LIVE_SL_CHANNEL)),
        received: e.received,
        secrets: [LIVE_SL_BOT, LIVE_SL_WEBHOOK],
      };
    });
  }
}

// ── Matrix ──────────────────────────────────────────────────────────────────

const MX_SERVER = 'conduit.example.com'; // CONDUIT_SERVER_NAME in scripts/it-services.mjs
const MX = {
  room: `#vibem-contract:${MX_SERVER}`,
  elsewhere: `#vibem-elsewhere:${MX_SERVER}`,
  token: 'replay-matrix-token-not-real-0001', // secret-scan: allow (fake)
  wrong: 'wrong-matrix-token-not-real-00001', // secret-scan: allow (fake)
  replayUrl: 'https://matrix.example.com',
};
const mxKinds = { name: 'matrix', kinds: ['notify'] as const };
const mxConfig = (url: string, token: string, room: string): IntegrationConfig =>
  contractConfig(mxKinds, token, { url, settings: { room } });
/** Deterministic transaction ids, so replayed sends match the recorded ones. */
const txnIds = () => {
  let n = 0;
  return () => `vibem-contract-${++n}`;
};

/** What the room holds (newest first from the server), read back through the same fetch. */
function mxReceived(fetchFn: FetchLike, url: string, token: string) {
  return async (): Promise<ReceivedNotification[]> => {
    const dir = await fetchFn(`${url}/_matrix/client/v3/directory/room/${encodeURIComponent(MX.room)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
    const { room_id } = (await dir.json()) as { room_id: string };
    const res = await fetchFn(`${url}/_matrix/client/v3/rooms/${encodeURIComponent(room_id)}/messages?dir=b&limit=50`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
    const { chunk = [] } = (await res.json()) as {
      chunk?: { type: string; content?: { msgtype?: string; body?: string } }[];
    };
    return chunk
      .filter((e) => e.type === 'm.room.message' && e.content?.msgtype === 'm.notice')
      .reverse()
      .map((e) => {
        const [title = '', ...rest] = (e.content?.body ?? '').split('\n');
        return { title, body: rest.join('\n'), actions: [] };
      });
  };
}

function mxScenario(scenario: Exclude<ContractScenario, 'unreachable'>, token: string) {
  return scenario === 'ok'
    ? { token, room: MX.room }
    : scenario === 'missing_scopes'
      ? { token, room: MX.elsewhere }
      : { token: MX.wrong, room: MX.room };
}
const MX_MISSING = { capability: 'send', scopes: [`member:${MX.elsewhere}`] };

describeIntegrationAdapterContract('matrix on recorded Conduit fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new MatrixIntegrationAdapter({ fetch: refused }),
        config: mxConfig(MX.replayUrl, MX.token, MX.room),
      };
    }
    const s = mxScenario(scenario, MX.token);
    const replay = replayFetch(fixture(`matrix-${scenario}`), {
      secrets: { token: s.token },
      baseUrl: MX.replayUrl,
    });
    return {
      adapter: new MatrixIntegrationAdapter({ fetch: replay.fetch }),
      config: mxConfig(MX.replayUrl, s.token, s.room),
      ...(scenario === 'missing_scopes' ? { missing: MX_MISSING } : {}),
      done: replay.done,
    };
  },
});

describeNotifyFacetContract('matrix on recorded Conduit fixtures', () => {
  const replay = replayFetch(fixture('matrix-notify'), {
    secrets: { token: MX.token, wrong: MX.wrong },
    baseUrl: MX.replayUrl,
  });
  const adapter = new MatrixIntegrationAdapter({ fetch: replay.fetch, txnId: txnIds() });
  return {
    channel: adapter.facets.notify(mxConfig(MX.replayUrl, MX.token, MX.room)),
    rejected: adapter.facets.notify(mxConfig(MX.replayUrl, MX.wrong, MX.room)),
    received: mxReceived(replay.fetch, MX.replayUrl, MX.token),
    secrets: [MX.token, MX.wrong],
    done: replay.done,
  };
});

describe('matrix adapter (VM-840)', () => {
  it('the fixtures hold no host, address or credential', () => {
    for (const s of RECORDED) {
      const text = readFileSync(fixture(`matrix-${s}`), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/vibem-test-conduit|authorization|set-cookie|\b172\.\d+\.\d+\.\d+/i);
    }
  });

  it('ok on the fixture: the account is named, the room joined, the server version read', async () => {
    const replay = replayFetch(fixture('matrix-ok'), { secrets: { token: MX.token }, baseUrl: MX.replayUrl });
    const r = await new MatrixIntegrationAdapter({ fetch: replay.fetch }).test(
      mxConfig(MX.replayUrl, MX.token, MX.room),
    );
    expect(r).toMatchObject({ ok: true, identity: `@vibem-bot:${MX_SERVER}`, version: expect.stringMatching(/^v1\./) });
    expect(r.capabilities.find((c) => c.name === 'send')).toMatchObject({ ok: true });
  });

  it('m.notice with escaped HTML: linked bold title, body lines, notes, the options as a hint', () => {
    expect(
      matrixContent({
        key: 'k',
        title: 'Pick <a> cache',
        body: 'Redis & memory\nsecond',
        urgency: 'normal',
        url: 'https://vibemachine.example.com/inbox?item=k&x="1"',
        notes: ['Answer in VibeMachine.'],
        actions: [
          { id: '0', label: 'Redis' },
          { id: '1', label: 'Memory' },
        ],
      }),
    ).toEqual({
      msgtype: 'm.notice',
      body: 'Pick <a> cache\nRedis & memory\nsecond\nAnswer in VibeMachine.\nOptions: Redis · Memory\nhttps://vibemachine.example.com/inbox?item=k&x="1"',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<b><a href="https://vibemachine.example.com/inbox?item=k&amp;x=&quot;1&quot;">Pick &lt;a&gt; cache</a></b><br>Redis &amp; memory<br>second<br><i>Answer in VibeMachine.</i><br>Options: Redis · Memory',
    });
  });

  it('not set up and not a homeserver: clear errors', async () => {
    const a = new MatrixIntegrationAdapter({ fetch: () => Promise.resolve(new Response('<html>', { status: 200 })) });
    expect(await a.test(mxConfig(MX.replayUrl, MX.token, 'general'))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not a Matrix room/),
    });
    expect(await a.test(mxConfig(MX.replayUrl, MX.token, MX.room))).toMatchObject({
      ok: false,
      reachable: true,
      error: expect.stringMatching(/does not answer like a Matrix homeserver/),
    });
  });
});

const LIVE_MX_URL = process.env.VIBEM_IT_CONDUIT_URL;
if (LIVE_MX_URL) {
  const source = `conduit (scripts/it-services.mjs, ${process.env.VIBEM_TEST_CONDUIT_IMAGE ?? 'matrixconduit/matrix-conduit:v0.9.0'})`;
  const password = `pw-${Math.random().toString(36).slice(2)}-contract`;
  /** Registers (or logs in) a user on the throwaway Conduit; returns its access token. */
  const account = async (user: string): Promise<string> => {
    const call = async (path: string, body: unknown, token?: string) => {
      const res = await fetch(`${LIVE_MX_URL}/_matrix/client/v3/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const r = await call('register', { username: user, password, auth: { type: 'm.login.dummy' } });
    if (r.status === 200) return String(r.body.access_token);
    throw new Error(`register ${user}: ${r.status} ${JSON.stringify(r.body)}`);
  };
  const createRoom = async (token: string, alias: string) => {
    const res = await fetch(`${LIVE_MX_URL}/_matrix/client/v3/createRoom`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ room_alias_name: alias, preset: 'private_chat', name: alias }),
    });
    if (res.status !== 200) throw new Error(`createRoom ${alias}: ${res.status} ${await res.text()}`);
  };
  let ready: Promise<string> | undefined;
  /** The bot's token, after the rooms exist (once per file). */
  const live = () =>
    (ready ??= (async () => {
      const suffix = Date.now().toString(36);
      const bot = await account('vibem-bot').catch(() => account(`vibem-bot-${suffix}`));
      const other = await account(`vibem-other-${suffix}`);
      await createRoom(bot, 'vibem-contract').catch(() => undefined);
      await createRoom(other, 'vibem-elsewhere').catch(() => undefined);
      return bot;
    })());

  describeIntegrationAdapterContract('matrix live (scripts/it-services.mjs run conduit)', {
    async setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return {
          adapter: new MatrixIntegrationAdapter(),
          config: mxConfig(LIVE_MX_URL.replace(/:\d+$/, ':1'), 'x', MX.room),
        };
      }
      const s = mxScenario(scenario, await live());
      const rec = recordingFetch((url, init) => fetch(url, init), {
        secrets: { token: s.token },
        baseUrl: LIVE_MX_URL,
        source,
      });
      return {
        adapter: new MatrixIntegrationAdapter({ fetch: rec.fetch }),
        config: mxConfig(LIVE_MX_URL, s.token, s.room),
        ...(scenario === 'missing_scopes' ? { missing: MX_MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(`matrix-${scenario}`));
        },
      };
    },
  });

  describeNotifyFacetContract('matrix live (scripts/it-services.mjs run conduit)', async () => {
    const token = await live();
    const rec = recordingFetch((url, init) => fetch(url, init), {
      secrets: { token, wrong: MX.wrong },
      baseUrl: LIVE_MX_URL,
      source,
    });
    const adapter = new MatrixIntegrationAdapter({ fetch: rec.fetch, txnId: txnIds() });
    return {
      channel: adapter.facets.notify(mxConfig(LIVE_MX_URL, token, MX.room)),
      rejected: adapter.facets.notify(mxConfig(LIVE_MX_URL, MX.wrong, MX.room)),
      received: mxReceived(rec.fetch, LIVE_MX_URL, token),
      secrets: [token],
      done: () => {
        if (recording()) rec.save(fixture('matrix-notify'));
      },
    };
  });
}
