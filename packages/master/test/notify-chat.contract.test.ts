// The `telegram` and `discord` notification adapters (tasks VM-838/839) on the adapter contract (SPEC §17.44.9) and
// the notify facet contract:
//  - in the normal gate on fixtures (fixtures/integrations/{telegram,discord}-*.json). They are synthetic, recorded
//    from the fakes in test/fake-chat-apis.ts with `VIBEM_FIXTURES_RECORD=1 pnpm vitest run
//    packages/master/test/notify-chat.contract.test.ts`; live answers would carry the owner's chat and guild ids, so
//    the live suites check without recording;
//  - live with the owner's test bot / webhook (an owner check, never the gate; nothing else is posted):
//      VIBEM_IT_TELEGRAM_TOKEN + VIBEM_IT_TELEGRAM_CHAT, VIBEM_IT_DISCORD_WEBHOOK_URL
//      [+ VIBEM_IT_DISCORD_BOT_TOKEN + VIBEM_IT_DISCORD_CHANNEL] pnpm vitest run packages/master/test/notify-chat.contract.test.ts
// Scenarios: ok = the bot in its chat / the webhook; missing_scopes = a chat the bot is not in / a channel the Discord
// bot cannot see; unauthorized = a wrong token; unreachable = refused.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { DiscordIntegrationAdapter, discordTarget, escapeDiscord } from '../src/integrations/notify-discord.js';
import { TelegramIntegrationAdapter } from '../src/integrations/notify-telegram.js';
import { fakeDiscord, fakeTelegram } from './fake-chat-apis.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeNotifyFacetContract, type ReceivedNotification } from './notify-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (name: string) => join(FIXTURES, `${name}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized'] as const;
type Recorded = (typeof RECORDED)[number];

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

/**
 * Where a fixture-backed setup gets its answers: replaying the fixture, or — recording (`VIBEM_FIXTURES_RECORD=1`)
 * — the fake behind a recorder that saves it in `done`.
 */
function fixtureFetch(name: string, fake: FetchLike, secrets: Record<string, string>) {
  if (recording()) {
    const rec = recordingFetch(fake, { secrets, source: 'synthetic (test/fake-chat-apis.ts); live suites check' });
    return { fetch: rec.fetch, done: () => rec.save(fixture(name)) };
  }
  const replay = replayFetch(fixture(name), { secrets });
  return { fetch: replay.fetch, done: replay.done };
}

// ── Telegram ────────────────────────────────────────────────────────────────

const TG = {
  token: '7000001:replay-bot-token-not-real-0000', // secret-scan: allow (fake)
  chat: '424242',
  wrong: '7000001:wrong-bot-token-not-real-000', // secret-scan: allow (fake)
};
const tgKinds = { name: 'telegram', kinds: ['notify'] as const };
const tgConfig = (token: string, chat: string): IntegrationConfig =>
  contractConfig(tgKinds, token, { url: null, settings: { chat_id: chat } });
const tgMissing = (chat: string) => ({ capability: 'send', scopes: [`member:${chat}`] });

const tgEcho = (url: string, body: unknown): ReceivedNotification | null => {
  if (!url.endsWith('/sendMessage')) return null;
  const r = (body as { result?: { text?: string; reply_markup?: { inline_keyboard?: { text: string }[][] } } })?.result;
  const [title = '', ...rest] = (r?.text ?? '').split('\n');
  return {
    title,
    body: rest.join('\n'),
    actions: (r?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text),
  };
};

describeIntegrationAdapterContract('telegram on Bot API fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return { adapter: new TelegramIntegrationAdapter({ fetch: refused }), config: tgConfig(TG.token, TG.chat) };
    }
    const token = scenario === 'unauthorized' ? TG.wrong : TG.token;
    const chat = scenario === 'missing_scopes' ? '-1009999' : TG.chat;
    const f = fixtureFetch(`telegram-${scenario}`, fakeTelegram(TG.token, TG.chat).fetch, { token });
    return {
      adapter: new TelegramIntegrationAdapter({ fetch: f.fetch }),
      config: tgConfig(token, chat),
      ...(scenario === 'missing_scopes' ? { missing: tgMissing(chat) } : {}),
      done: f.done,
    };
  },
});

describeNotifyFacetContract('telegram on Bot API fixtures', () => {
  const f = fixtureFetch('telegram-notify', fakeTelegram(TG.token, TG.chat).fetch, {
    token: TG.token,
    wrong: TG.wrong,
  });
  const e = echoes(f.fetch, tgEcho);
  const adapter = new TelegramIntegrationAdapter({ fetch: e.fetch });
  return {
    channel: adapter.facets.notify(tgConfig(TG.token, TG.chat)),
    rejected: adapter.facets.notify(tgConfig(TG.wrong, TG.chat)),
    received: e.received,
    secrets: [TG.token, TG.wrong],
    done: f.done,
  };
});

describe('telegram notify facet (VM-838)', () => {
  it('HTML with escaped text, notes, the link and one button per action; refs = the message id', async () => {
    const api = fakeTelegram(TG.token, TG.chat);
    const channel = new TelegramIntegrationAdapter({ fetch: api.fetch }).facets.notify(tgConfig(TG.token, TG.chat));
    const r = await channel.send({
      key: 'k',
      title: 'A <b> title',
      body: 'x & y',
      urgency: 'normal',
      url: 'https://vibemachine.example.com/inbox/k',
      notes: ['Tap an option to answer.'],
      actions: [{ id: 'answer:k:0', label: 'Yes' }],
    });
    expect(r).toEqual({ delivered: 1, failed: 0, refs: ['101'] });
    expect(api.sent[0]!.text).toBe(
      '<b>A &lt;b&gt; title</b>\nx &amp; y\n<i>Tap an option to answer.</i>\n<a href="https://vibemachine.example.com/inbox/k">Open in VibeMachine</a>',
    );
    expect(api.sent[0]!.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: 'answer:k:0' }]] });
  });

  it('a Bot API error never carries the token', async () => {
    const api = fakeTelegram(TG.token, TG.chat);
    const channel = new TelegramIntegrationAdapter({ fetch: api.fetch }).facets.notify(tgConfig(TG.wrong, TG.chat));
    const err = await channel.send({ key: 'k', title: 't', body: '', urgency: 'low' }).catch((e: Error) => e);
    expect(String(err)).toMatch(/Telegram sendMessage: Unauthorized/);
    expect(String(err)).not.toContain('wrong-bot-token');
  });
});

const LIVE_TG_TOKEN = process.env.VIBEM_IT_TELEGRAM_TOKEN; // secret-scan: allow (env reference)
const LIVE_TG_CHAT = process.env.VIBEM_IT_TELEGRAM_CHAT;
if (LIVE_TG_TOKEN && LIVE_TG_CHAT) {
  describeIntegrationAdapterContract('telegram live (the owner’s test bot)', {
    setup(scenario: ContractScenario) {
      const live = new TelegramIntegrationAdapter();
      switch (scenario) {
        case 'ok':
          return { adapter: live, config: tgConfig(LIVE_TG_TOKEN, LIVE_TG_CHAT) };
        case 'missing_scopes':
          return { adapter: live, config: tgConfig(LIVE_TG_TOKEN, '-1001'), missing: tgMissing('-1001') };
        case 'unauthorized':
          return { adapter: live, config: tgConfig(TG.wrong, LIVE_TG_CHAT) };
        case 'unreachable':
          return {
            adapter: new TelegramIntegrationAdapter({ fetch: refused }),
            config: tgConfig(LIVE_TG_TOKEN, LIVE_TG_CHAT),
          };
      }
    },
  });
  describeNotifyFacetContract('telegram live (the owner’s test bot)', () => {
    const e = echoes((url, init) => fetch(url, init), tgEcho);
    const adapter = new TelegramIntegrationAdapter({ fetch: e.fetch });
    return {
      channel: adapter.facets.notify(tgConfig(LIVE_TG_TOKEN, LIVE_TG_CHAT)),
      rejected: adapter.facets.notify(tgConfig(TG.wrong, LIVE_TG_CHAT)),
      received: e.received,
      secrets: [LIVE_TG_TOKEN],
    };
  });
}

// ── Discord ─────────────────────────────────────────────────────────────────

const DC = {
  webhookId: '1300000000000000077',
  webhookToken: 'replay-webhook-token-not-real-0123456789abcdef', // secret-scan: allow (fake)
  webhookChannel: '1300000000000000010',
  botToken: 'replay-discord-bot-token-not-real.0000', // secret-scan: allow (fake)
  botChannel: '1300000000000000020',
  wrong: 'wrong-webhook-token-not-real-0123456789abcdef', // secret-scan: allow (fake)
};
const webhookUrl = (id: string, token: string) => `https://discord.com/api/webhooks/${id}/${token}`;
const dcKinds = { name: 'discord', kinds: ['notify'] as const };
const dcWebhook = (url: string): IntegrationConfig => contractConfig(dcKinds, url, { url: null });
const dcBot = (token: string, channel: string): IntegrationConfig =>
  contractConfig(dcKinds, token, { url: null, settings: { channel_id: channel } });
const dcMissing = (channel: string) => ({ capability: 'send', scopes: [`view_channel:${channel}`] });
const dcFake = () =>
  fakeDiscord({
    webhook: { id: DC.webhookId, token: DC.webhookToken, channel: DC.webhookChannel },
    bot: { token: DC.botToken, channel: DC.botChannel },
  });

const dcEcho = (_url: string, body: unknown): ReceivedNotification | null => {
  const e = (body as { embeds?: { title?: string; description?: string }[] } | null)?.embeds?.[0];
  return e ? { title: e.title ?? '', body: e.description ?? '', actions: [] } : null;
};

describeIntegrationAdapterContract('discord on Discord API fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new DiscordIntegrationAdapter({ fetch: refused }),
        config: dcWebhook(webhookUrl(DC.webhookId, DC.webhookToken)),
      };
    }
    // ok and unauthorized: the webhook; missing_scopes: the bot and a channel it cannot see.
    const secrets = { token: DC.webhookToken, wrong: DC.wrong, bot: DC.botToken };
    const f = fixtureFetch(`discord-${scenario}`, dcFake().fetch, secrets);
    const config =
      scenario === 'ok'
        ? dcWebhook(webhookUrl(DC.webhookId, DC.webhookToken))
        : scenario === 'unauthorized'
          ? dcWebhook(webhookUrl(DC.webhookId, DC.wrong))
          : dcBot(DC.botToken, '1300000000000000099');
    return {
      adapter: new DiscordIntegrationAdapter({ fetch: f.fetch }),
      config,
      ...(scenario === 'missing_scopes' ? { missing: dcMissing('1300000000000000099') } : {}),
      done: f.done,
    };
  },
});

describeNotifyFacetContract('discord webhook on Discord API fixtures', () => {
  const f = fixtureFetch('discord-notify', dcFake().fetch, { token: DC.webhookToken, wrong: DC.wrong });
  const e = echoes(f.fetch, dcEcho);
  const adapter = new DiscordIntegrationAdapter({ fetch: e.fetch });
  return {
    channel: adapter.facets.notify(dcWebhook(webhookUrl(DC.webhookId, DC.webhookToken))),
    rejected: adapter.facets.notify(dcWebhook(webhookUrl(DC.webhookId, DC.wrong))),
    received: e.received,
    secrets: [DC.webhookToken, DC.wrong, webhookUrl(DC.webhookId, DC.webhookToken)],
    done: f.done,
  };
});

describeNotifyFacetContract('discord bot on a fake Discord', () => {
  const e = echoes(dcFake().fetch, dcEcho);
  const adapter = new DiscordIntegrationAdapter({ fetch: e.fetch });
  return {
    channel: adapter.facets.notify(dcBot(DC.botToken, DC.botChannel)),
    rejected: adapter.facets.notify(dcBot('wrong-bot-token-not-real', DC.botChannel)),
    received: e.received,
    secrets: [DC.botToken],
  };
});

describe('discord adapter (VM-839)', () => {
  it('the fixtures exist (record them with VIBEM_FIXTURES_RECORD=1)', () => {
    for (const p of ['telegram', 'discord'])
      for (const s of [...RECORDED, 'notify'] as (Recorded | 'notify')[])
        expect(existsSync(fixture(`${p}-${s}`))).toBe(true);
  });

  it('targets: a webhook URL, a webhook id + token, a bot with a channel; anything else is a clear error', () => {
    const t = DC.webhookToken;
    expect(discordTarget({ auth: { secret: webhookUrl(DC.webhookId, t) } as never, settings: {} })).toEqual({
      mode: 'webhook',
      id: DC.webhookId,
      token: t,
    });
    expect(
      discordTarget({
        auth: { secret: `https://discordapp.com/api/v10/webhooks/${DC.webhookId}/${t}` } as never,
        settings: {},
      }),
    ).toMatchObject({ mode: 'webhook' });
    expect(discordTarget({ auth: { secret: t } as never, settings: { webhook_id: DC.webhookId } })).toMatchObject({
      mode: 'webhook',
      id: DC.webhookId,
    });
    expect(discordTarget({ auth: { secret: DC.botToken } as never, settings: { channel_id: DC.botChannel } })).toEqual({
      mode: 'bot',
      token: DC.botToken,
      channel: DC.botChannel,
    });
    expect(discordTarget({ auth: { secret: 'just-text' } as never, settings: {} })).toMatchObject({
      error: expect.stringMatching(/webhook URL/),
    });
    expect(discordTarget({ auth: { secret: null } as never, settings: {} })).toMatchObject({
      error: expect.stringMatching(/not set up/),
    });
  });

  it('one embed: title, escaped body, notes, the options as a hint, the link, a colour per urgency, no mentions', async () => {
    const api = dcFake();
    const r = await new DiscordIntegrationAdapter({ fetch: api.fetch }).facets
      .notify(dcWebhook(webhookUrl(DC.webhookId, DC.webhookToken)))
      .send({
        key: 'k',
        title: 'Pick a cache',
        body: 'Redis *or* memory? @everyone',
        urgency: 'high',
        url: 'https://vibemachine.example.com/inbox?item=k',
        notes: ['Answer in VibeMachine (open the title).'],
        actions: [
          { id: '0', label: 'Redis' },
          { id: '1', label: 'In_memory' },
        ],
      });
    expect(r).toMatchObject({ delivered: 1, failed: 0, refs: [expect.stringMatching(/^\d+$/)] });
    expect(api.sent[0]!.body).toEqual({
      embeds: [
        {
          title: 'Pick a cache',
          description:
            'Redis \\*or\\* memory? @everyone\n*Answer in VibeMachine (open the title).*\nOptions: Redis · In\\_memory',
          color: 0xe03131,
          url: 'https://vibemachine.example.com/inbox?item=k',
        },
      ],
      allowed_mentions: { parse: [] },
    });
    expect(escapeDiscord('> quote\n`code` |x| ~y~')).toBe('\\> quote\n\\`code\\` \\|x\\| \\~y\\~');
  });

  it('bot mode: identity, the channel it sees; a revoked token is revoked; errors never carry the token', async () => {
    const api = dcFake();
    const a = new DiscordIntegrationAdapter({ fetch: api.fetch });
    expect(await a.test(dcBot(DC.botToken, DC.botChannel))).toMatchObject({ ok: true, identity: 'bot vibem-contract' });
    expect(await a.health(dcBot('revoked-not-real', DC.botChannel))).toMatchObject({ ok: false, revoked: true });
    const err = await a.facets
      .notify(dcWebhook(webhookUrl(DC.webhookId, DC.wrong)))
      .send({ key: 'k', title: 't', body: '', urgency: 'low' })
      .catch((e: Error) => e);
    expect(String(err)).toMatch(/Discord answered 401: Invalid Webhook Token/);
    expect(String(err)).not.toContain(DC.wrong);
  });
});

const LIVE_DC_WEBHOOK = process.env.VIBEM_IT_DISCORD_WEBHOOK_URL; // secret-scan: allow (env reference)
const LIVE_DC_BOT = process.env.VIBEM_IT_DISCORD_BOT_TOKEN; // secret-scan: allow (env reference)
const LIVE_DC_CHANNEL = process.env.VIBEM_IT_DISCORD_CHANNEL;
if (LIVE_DC_WEBHOOK) {
  const t = discordTarget({ auth: { secret: LIVE_DC_WEBHOOK } as never, settings: {} });
  const wrong = 'id' in t ? webhookUrl(t.id, DC.wrong) : LIVE_DC_WEBHOOK;
  describeIntegrationAdapterContract('discord live (the owner’s test webhook/bot)', {
    setup(scenario: ContractScenario) {
      const live = new DiscordIntegrationAdapter();
      switch (scenario) {
        case 'ok':
          return { adapter: live, config: dcWebhook(LIVE_DC_WEBHOOK) };
        case 'missing_scopes':
          return LIVE_DC_BOT
            ? {
                adapter: live,
                config: dcBot(LIVE_DC_BOT, '1000000000000000001'),
                missing: dcMissing('1000000000000000001'),
              }
            : null;
        case 'unauthorized':
          return { adapter: live, config: dcWebhook(wrong) };
        case 'unreachable':
          return { adapter: new DiscordIntegrationAdapter({ fetch: refused }), config: dcWebhook(LIVE_DC_WEBHOOK) };
      }
    },
  });
  describeNotifyFacetContract('discord webhook live', () => {
    const e = echoes((url, init) => fetch(url, init), dcEcho);
    const adapter = new DiscordIntegrationAdapter({ fetch: e.fetch });
    return {
      channel: adapter.facets.notify(dcWebhook(LIVE_DC_WEBHOOK)),
      rejected: adapter.facets.notify(dcWebhook(wrong)),
      received: e.received,
      secrets: [LIVE_DC_WEBHOOK, ...('token' in t ? [t.token] : [])],
    };
  });
  if (LIVE_DC_BOT && LIVE_DC_CHANNEL) {
    describeNotifyFacetContract('discord bot live', () => {
      const e = echoes((url, init) => fetch(url, init), dcEcho);
      const adapter = new DiscordIntegrationAdapter({ fetch: e.fetch });
      return {
        channel: adapter.facets.notify(dcBot(LIVE_DC_BOT, LIVE_DC_CHANNEL)),
        rejected: adapter.facets.notify(dcBot('wrong-bot-token-not-real', LIVE_DC_CHANNEL)),
        received: e.received,
        secrets: [LIVE_DC_BOT],
      };
    });
  }
}
