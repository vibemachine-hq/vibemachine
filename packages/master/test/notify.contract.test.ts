// The notification adapters (task VM-838) on the adapter contract (SPEC §17.44.9) and the notify facet contract:
//  - ntfy in the normal gate on fixtures recorded against a real ntfy (fixtures/integrations/ntfy-*.json), and live
//    against the throwaway ntfy of the integration test kit:
//      VIBEM_FIXTURES_RECORD=1 node scripts/it-services.mjs run ntfy -- \
//        pnpm vitest run packages/master/test/notify.contract.test.ts
//    (VIBEM_IT_NTFY_URL/TOKEN/READER/READER_PASSWORD; with VIBEM_FIXTURES_RECORD=1 that run re-records the fixtures).
//    Scenarios: ok = the writer's access token; missing_scopes = the read-only user (Basic); unauthorized = a wrong
//    token; unreachable = refused.
//  - Telegram on a fake Bot API (the real one needs the owner's bot; its live smoke is `vibem integration smoke`):
//    missing_scopes = a chat the bot is not in.
//  - Web push on a fake push service (devices are browsers): unreachable = no push service on the master.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationConfig } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { NtfyIntegrationAdapter, ntfyAuth } from '../src/integrations/notify-ntfy.js';
import { TelegramIntegrationAdapter } from '../src/integrations/notify-telegram.js';
import {
  WebpushIntegrationAdapter,
  type WebpushDeps,
  type WebpushPayload,
} from '../src/integrations/notify-webpush.js';
import { recording, recordingFetch, replayFetch } from './http-fixtures.js';
import { contractConfig, describeIntegrationAdapterContract, type ContractScenario } from './integration-contract.js';
import { describeNotifyFacetContract, type ReceivedNotification } from './notify-contract.js';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'integrations');
const fixture = (scenario: string) => join(FIXTURES, `ntfy-${scenario}.json`);
const RECORDED = ['ok', 'missing_scopes', 'unauthorized'] as const;
const TOPIC = 'vibem-contract';
const WRONG = 'tk_wrongwrongwrongwrongwrongwrong'; // secret-scan: allow (fake)

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

// ── ntfy ────────────────────────────────────────────────────────────────────

const ntfyKinds = { name: 'ntfy', kinds: ['notify'] as const };

function ntfyConfig(url: string, secret: string, user?: string): IntegrationConfig {
  return contractConfig(ntfyKinds, secret, {
    url,
    settings: { topic: TOPIC },
    auth: user ? { method: 'basic', username: user } : { method: 'token' },
  });
}

/** The ntfy scenario's missing capability: the read-only user may not publish to the topic. */
const NTFY_MISSING = { capability: 'send', scopes: [`write:${TOPIC}`] };

/** What the topic holds, polled back through the same (recorded/replayed) fetch. */
function ntfyReceived(fetchFn: FetchLike, cfg: IntegrationConfig) {
  return async (): Promise<ReceivedNotification[]> => {
    const auth = ntfyAuth(cfg);
    const res = await fetchFn(`${cfg.url}/${TOPIC}/json?poll=1&since=all`, {
      method: 'GET',
      headers: auth ? { authorization: auth } : {},
    });
    return (await res.text())
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { event: string; title?: string; message?: string; actions?: { label: string }[] })
      .filter((m) => m.event === 'message')
      .map((m) => ({ title: m.title ?? '', body: m.message ?? '', actions: (m.actions ?? []).map((a) => a.label) }));
  };
}

function ntfyFacetSubject(fetchFn: FetchLike, url: string, token: string, done?: () => void) {
  const adapter = new NtfyIntegrationAdapter({ fetch: fetchFn });
  const cfg = ntfyConfig(url, token);
  return {
    channel: adapter.facets.notify(cfg),
    rejected: adapter.facets.notify(ntfyConfig(url, WRONG)),
    received: ntfyReceived(fetchFn, cfg),
    secrets: [token],
    ...(done ? { done } : {}),
  };
}

const REPLAY_URL = 'https://ntfy.example.com';
const REPLAY_SECRETS: Record<(typeof RECORDED)[number], { secret: string; user?: string }> = {
  ok: { secret: 'tk_replaywriterreplaywriterreplay' }, // secret-scan: allow (fake)
  missing_scopes: { secret: 'replay-reader-password-not-real', user: 'vibem-reader' }, // secret-scan: allow (fake)
  unauthorized: { secret: WRONG },
};

describeIntegrationAdapterContract('ntfy on recorded ntfy fixtures', {
  setup(scenario: ContractScenario) {
    if (scenario === 'unreachable') {
      return {
        adapter: new NtfyIntegrationAdapter({ fetch: refused }),
        config: ntfyConfig(REPLAY_URL, REPLAY_SECRETS.ok.secret),
      };
    }
    const { secret, user } = REPLAY_SECRETS[scenario];
    const replay = replayFetch(fixture(scenario), { secrets: { token: secret }, baseUrl: REPLAY_URL });
    return {
      adapter: new NtfyIntegrationAdapter({ fetch: replay.fetch }),
      config: ntfyConfig(REPLAY_URL, secret, user),
      ...(scenario === 'missing_scopes' ? { missing: NTFY_MISSING } : {}),
      done: replay.done,
    };
  },
});

describeNotifyFacetContract('ntfy on recorded ntfy fixtures', () => {
  const token = REPLAY_SECRETS.ok.secret;
  const replay = replayFetch(fixture('notify'), { secrets: { token, wrong: WRONG }, baseUrl: REPLAY_URL });
  return ntfyFacetSubject(replay.fetch, REPLAY_URL, token, replay.done);
});

describe('ntfy adapter on recorded fixtures (VM-838)', () => {
  it('the fixtures hold no host, address or credential', () => {
    for (const s of [...RECORDED, 'notify']) {
      const text = readFileSync(fixture(s), 'utf8');
      expect(text).toContain('{{base}}');
      expect(text).not.toMatch(/vibem-test-ntfy|authorization|set-cookie|\b172\.\d+\.\d+\.\d+|tk_[A-Za-z0-9]{29}/i);
    }
  });

  it('ok: the writer is named, its grant covers the topic', async () => {
    const { secret } = REPLAY_SECRETS.ok;
    const replay = replayFetch(fixture('ok'), { secrets: { token: secret }, baseUrl: REPLAY_URL });
    const r = await new NtfyIntegrationAdapter({ fetch: replay.fetch }).test(ntfyConfig(REPLAY_URL, secret));
    expect(r).toMatchObject({ ok: true, identity: 'vibem-writer' });
    expect(r.capabilities.find((c) => c.name === 'send')).toMatchObject({ ok: true, detail: null });
  });

  it('unauthorized: the message names ntfy and the 401', async () => {
    const replay = replayFetch(fixture('unauthorized'), { secrets: { token: WRONG }, baseUrl: REPLAY_URL });
    const r = await new NtfyIntegrationAdapter({ fetch: replay.fetch }).test(ntfyConfig(REPLAY_URL, WRONG));
    expect(r.error).toMatch(/^ntfy rejected the login \(401\)/);
  });

  it('not an ntfy server: a clear error', async () => {
    const fetchFn: FetchLike = () => Promise.resolve(new Response('<html>hi</html>', { status: 200 }));
    const r = await new NtfyIntegrationAdapter({ fetch: fetchFn }).test(ntfyConfig(REPLAY_URL, 'x'));
    expect(r).toMatchObject({ ok: false, reachable: true, error: expect.stringMatching(/not an ntfy server/) });
  });
});

const LIVE_URL = process.env.VIBEM_IT_NTFY_URL;
const LIVE_TOKEN = process.env.VIBEM_IT_NTFY_TOKEN; // secret-scan: allow (env reference)
const LIVE_READER = process.env.VIBEM_IT_NTFY_READER;
const LIVE_READER_PASSWORD = process.env.VIBEM_IT_NTFY_READER_PASSWORD; // secret-scan: allow (env reference)
if (LIVE_URL && LIVE_TOKEN && LIVE_READER && LIVE_READER_PASSWORD) {
  const source = `ntfy (scripts/it-services.mjs, ${process.env.VIBEM_TEST_NTFY_IMAGE ?? 'binwiederhier/ntfy:v2.11.0'})`;
  describeIntegrationAdapterContract('ntfy live (scripts/it-services.mjs run ntfy)', {
    setup(scenario: ContractScenario) {
      if (scenario === 'unreachable') {
        return { adapter: new NtfyIntegrationAdapter(), config: ntfyConfig(LIVE_URL.replace(/:\d+$/, ':1'), 'x') };
      }
      const [secret, user] =
        scenario === 'ok'
          ? [LIVE_TOKEN]
          : scenario === 'missing_scopes'
            ? [LIVE_READER_PASSWORD, LIVE_READER]
            : [WRONG];
      const rec = recordingFetch((url, init) => fetch(url, init), {
        secrets: { token: secret },
        baseUrl: LIVE_URL,
        source,
      });
      return {
        adapter: new NtfyIntegrationAdapter({ fetch: rec.fetch }),
        config: ntfyConfig(LIVE_URL, secret, user),
        ...(scenario === 'missing_scopes' ? { missing: NTFY_MISSING } : {}),
        done: () => {
          if (recording()) rec.save(fixture(scenario));
        },
      };
    },
  });

  describeNotifyFacetContract('ntfy live (scripts/it-services.mjs run ntfy)', () => {
    const rec = recordingFetch((url, init) => fetch(url, init), {
      secrets: { token: LIVE_TOKEN, wrong: WRONG },
      baseUrl: LIVE_URL,
      source,
    });
    return ntfyFacetSubject(rec.fetch, LIVE_URL, LIVE_TOKEN, () => {
      if (recording()) rec.save(fixture('notify'));
    });
  });
}

// ── Telegram (fake Bot API) ─────────────────────────────────────────────────

const BOT_TOKEN = '123456:fake-bot-token-not-real'; // secret-scan: allow (fake)
const CHAT = '-1001234';

/** A fake Bot API at api.telegram.org: getMe, getChat (the bot is in {@link CHAT} only), sendMessage. */
function fakeBotApi() {
  const sent: { text: string; reply_markup?: { inline_keyboard: { text: string }[][] } }[] = [];
  const answer = (status: number, body: object) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  const fetchFn: FetchLike = (url, init = {}) => {
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!m) return Promise.reject(new TypeError('fetch failed'));
    if (m[1] !== BOT_TOKEN) return answer(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
    const notInChat = () => answer(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
    switch (m[2]) {
      case 'getMe':
        return answer(200, { ok: true, result: { id: 123456, is_bot: true, username: 'vibem_contract_bot' } });
      case 'getChat':
        return String(body.chat_id) === CHAT ? answer(200, { ok: true, result: { id: Number(CHAT) } }) : notInChat();
      case 'sendMessage':
        if (String(body.chat_id) !== CHAT) return notInChat();
        sent.push(body as (typeof sent)[number]);
        return answer(200, { ok: true, result: { message_id: sent.length } });
      default:
        return answer(404, { ok: false, error_code: 404, description: 'Not Found' });
    }
  };
  const received = (): Promise<ReceivedNotification[]> =>
    Promise.resolve(
      sent.map((s) => {
        const [first = '', ...rest] = s.text.split('\n');
        const unhtml = (t: string) =>
          t
            .replace(/<[^>]+>/g, '')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');
        return {
          title: unhtml(first),
          body: unhtml(rest.join('\n')),
          actions: (s.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text),
        };
      }),
    );
  return { fetch: fetchFn, sent, received };
}

const tgConfig = (token: string, chat = CHAT) =>
  contractConfig({ name: 'telegram', kinds: ['notify'] }, token, { url: null, settings: { chat_id: chat } });

describeIntegrationAdapterContract('telegram on a fake Bot API', {
  setup(scenario: ContractScenario) {
    const api = fakeBotApi();
    switch (scenario) {
      case 'ok':
        return { adapter: new TelegramIntegrationAdapter({ fetch: api.fetch }), config: tgConfig(BOT_TOKEN) };
      case 'missing_scopes':
        return {
          adapter: new TelegramIntegrationAdapter({ fetch: api.fetch }),
          config: tgConfig(BOT_TOKEN, '-1009999'),
          missing: { capability: 'send', scopes: ['member:-1009999'] },
        };
      case 'unauthorized':
        return {
          adapter: new TelegramIntegrationAdapter({ fetch: api.fetch }),
          config: tgConfig('999:revoked-not-real'),
        };
      case 'unreachable':
        return { adapter: new TelegramIntegrationAdapter({ fetch: refused }), config: tgConfig(BOT_TOKEN) };
    }
  },
});

describeNotifyFacetContract('telegram on a fake Bot API', () => {
  const api = fakeBotApi();
  const adapter = new TelegramIntegrationAdapter({ fetch: api.fetch });
  return {
    channel: adapter.facets.notify(tgConfig(BOT_TOKEN)),
    rejected: adapter.facets.notify(tgConfig('999:revoked-not-real')),
    received: api.received,
    secrets: [BOT_TOKEN, '999:revoked-not-real'],
  };
});

describe('telegram notify facet (VM-838)', () => {
  it('HTML with escaped text, notes, the link and one button per action; refs = the message id', async () => {
    const api = fakeBotApi();
    const channel = new TelegramIntegrationAdapter({ fetch: api.fetch }).facets.notify(tgConfig(BOT_TOKEN));
    const r = await channel.send({
      key: 'k',
      title: 'A <b> title',
      body: 'x & y',
      urgency: 'normal',
      url: 'https://vibemachine.example.com/inbox/k',
      notes: ['Tap an option to answer.'],
      actions: [{ id: 'answer:k:0', label: 'Yes' }],
    });
    expect(r).toEqual({ delivered: 1, failed: 0, refs: ['1'] });
    expect(api.sent[0]!.text).toBe(
      '<b>A &lt;b&gt; title</b>\nx &amp; y\n<i>Tap an option to answer.</i>\n<a href="https://vibemachine.example.com/inbox/k">Open in VibeMachine</a>',
    );
    expect(api.sent[0]!.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Yes', callback_data: 'answer:k:0' }]] });
  });

  it('a Bot API error never carries the token', async () => {
    const api = fakeBotApi();
    const channel = new TelegramIntegrationAdapter({ fetch: api.fetch }).facets.notify(
      tgConfig('999:revoked-not-real'),
    );
    const err = await channel.send({ key: 'k', title: 't', body: '', urgency: 'low' }).catch((e: Error) => e);
    expect(String(err)).toMatch(/Telegram sendMessage: Unauthorized/);
    expect(String(err)).not.toContain('revoked-not-real');
  });
});

// ── Web push (fake push service) ────────────────────────────────────────────

function fakePush(devices = 1) {
  const payloads: WebpushPayload[] = [];
  const deps: WebpushDeps = {
    sendAll: (p) => {
      payloads.push(p);
      return Promise.resolve({
        sent: devices,
        failed: 0,
        removed: 0,
        results: Array.from({ length: devices }, (_, i) => ({ id: `sub-${i}`, status: 201, error: null })),
      });
    },
    subscriptions: () => devices,
    vapid: () => ({ ok: true }),
  };
  const received = (): Promise<ReceivedNotification[]> =>
    Promise.resolve(
      payloads.map((p) => ({ title: p.title, body: p.body, actions: (p.actions ?? []).map((a) => a.title) })),
    );
  return { deps, payloads, received };
}

const wpConfig = () =>
  contractConfig({ name: 'webpush', kinds: ['notify'] }, '', { url: null, auth: { method: 'none', secret: null } });

describeIntegrationAdapterContract('webpush on a fake push service', {
  setup(scenario: ContractScenario) {
    if (scenario === 'ok') {
      const push = fakePush();
      return { adapter: new WebpushIntegrationAdapter(() => push.deps), config: wpConfig() };
    }
    if (scenario === 'unreachable')
      return { adapter: new WebpushIntegrationAdapter(() => undefined), config: wpConfig() };
    return null; // no credential and no scopes: devices subscribe in the browser
  },
});

describeNotifyFacetContract('webpush on a fake push service', () => {
  const push = fakePush(2);
  return {
    channel: new WebpushIntegrationAdapter(() => push.deps).facets.notify(),
    received: push.received,
    secrets: [],
  };
});

describe('webpush notify facet (VM-838)', () => {
  it('one payload per message: tag = key, deep link, at most two answer buttons, gone devices reported', async () => {
    const payloads: WebpushPayload[] = [];
    const deps: WebpushDeps = {
      sendAll: (p) => {
        payloads.push(p);
        return Promise.resolve({
          sent: 1,
          failed: 1,
          removed: 1,
          results: [
            { id: 'a', status: 201, error: null },
            { id: 'b', status: 410, error: 'gone' },
          ],
        });
      },
      subscriptions: () => 2,
      vapid: () => ({ ok: true }),
    };
    const r = await new WebpushIntegrationAdapter(() => deps).facets.notify().send({
      key: 'item-1',
      title: 't',
      body: 'b',
      urgency: 'high',
      url: '/inbox/item-1',
      actions: [
        { id: '0', label: 'A', url: '/a' },
        { id: '1', label: 'B', url: '/b' },
        { id: '2', label: 'C', url: '/c' },
        { id: '3', label: 'no link' },
      ],
    });
    expect(r).toEqual({ delivered: 1, failed: 1, expired: ['b'] });
    expect(payloads[0]).toMatchObject({ tag: 'item-1', url: '/inbox/item-1', urgency: 'high' });
    expect(payloads[0]!.actions?.map((a) => a.title)).toEqual(['A', 'B']);
  });
});
