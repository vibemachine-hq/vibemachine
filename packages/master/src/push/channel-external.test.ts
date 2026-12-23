// A built-in channel whose credential is an external secret ref (VM-852): it is read when a notification is sent, and
// a backend that is down is a failed delivery, not silence (VM-2879).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NOTIFY_EVENTS,
  type EventEnvelope,
  type InboxItem,
  type IntegrationAdapter,
  type IntegrationConfig,
} from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import { watchdogChannel } from '../inbox/master-down.js';
import { DeliverChannel, SMTP_CHANNEL, WEBHOOK_CHANNEL } from './deliver-channel.js';
import { DiscordChannel } from './discord.js';
import { MatrixChannel } from './matrix.js';
import { NtfyChannel } from './ntfy.js';
import { PushService } from './service.js';
import { SlackChannel } from './slack.js';
import { TelegramChannel } from './telegram.js';
import { memoryDb } from '../../test/db.js';

const REF = 'vault-main:kv/notify#token';
const APP_REF = 'vault-main:kv/notify#app';
const VALUE = 'fake-external-value-not-real'; // secret-scan: allow (fake)
const DOWN = `secret ${REF} cannot be read from vault-main: connect ECONNREFUSED`;

/** The vault as `SecretVault` answers external refs: `get` knows none, `reveal` only what `resolve` has read. */
function externalVault() {
  const cache = new Map<string, string>();
  const down = new Set<string>();
  return {
    cache,
    down,
    get: () => undefined,
    put: () => {},
    reveal: (name: string) => {
      const value = cache.get(name);
      if (value === undefined) throw new Error('is being read: retry in a moment');
      return value;
    },
    resolve: async (name: string) => {
      await Promise.resolve(); // the backend's answer never comes at once
      if (down.has(name)) throw new Error(DOWN);
      cache.set(name, VALUE);
      return VALUE;
    },
  };
}

type Channel = 'ntfy' | 'telegram' | 'discord' | 'slack' | 'matrix' | 'smtp' | 'webhook';
const ROWS: Record<Channel, { url: string | null; username?: string; settings: Record<string, unknown> }> = {
  ntfy: { url: 'https://ntfy.example.com', settings: { topic: 'alerts' } },
  telegram: { url: null, settings: { chat_id: '42' } },
  discord: { url: null, settings: { channel_id: '1' } },
  slack: { url: null, settings: { channel_id: 'C1' } },
  matrix: { url: 'https://matrix.example.com', settings: { room: '!r:example.com' } },
  smtp: {
    url: 'smtp://mail.example.com',
    username: 'bot',
    settings: { from: 'a@example.com', to: ['b@example.com'] },
  },
  webhook: { url: 'https://hook.example.com', settings: {} },
};
const CHANNELS = Object.keys(ROWS) as Channel[];

let db: MasterDatabase;
let vault: ReturnType<typeof externalVault>;
let sent: { cfg: IntegrationConfig; actions: number }[];
beforeEach(() => {
  db = memoryDb();
  vault = externalVault();
  sent = [];
});
afterEach(() => db.close());

function addRow(channel: Channel, extra: Record<string, string> = {}): void {
  const { url, username, settings } = ROWS[channel];
  db.repos.integrations.create({
    name: channel,
    provider: channel,
    kinds: ['notify'],
    url,
    auth: { method: username ? 'basic' : 'token', username: username ?? null, secret: REF, extra },
    settings,
    capabilities: [],
    allowed_projects: [],
    enabled: true,
    mcp: { enabled: false },
    health: UNKNOWN_HEALTH,
    source: 'owner',
    migrated_table: null,
    migrated_key: null,
  });
}

const adapter = {
  facets: {
    notify: (cfg: IntegrationConfig) => ({
      send: (m: { actions?: unknown[] }) => {
        sent.push({ cfg, actions: m.actions?.length ?? 0 });
        return Promise.resolve({});
      },
    }),
  },
} as unknown as IntegrationAdapter;

function sender(channel: Channel) {
  const deps = { repos: db.repos, vault, adapter, answer: (i: InboxItem) => i };
  switch (channel) {
    case 'ntfy':
      return new NtfyChannel(deps);
    case 'telegram':
      return new TelegramChannel(deps);
    case 'discord':
      return new DiscordChannel(deps);
    case 'slack':
      return new SlackChannel(deps);
    case 'matrix':
      return new MatrixChannel(deps);
    case 'smtp':
      return new DeliverChannel(deps, SMTP_CHANNEL);
    case 'webhook':
      return new DeliverChannel(deps, WEBHOOK_CHANNEL);
  }
}

const item = {
  id: '01MAH7H0JZVNJFNEZR1ESQ0QEJ',
  type: 'question',
  status: 'open',
  urgency: 'urgent',
  blocking: true,
  title: 'Which one?',
  context: '',
  options: [{ key: 'a', label: 'A' }],
} as unknown as InboxItem;
const event = { type: 'inbox.created', project_id: null, data: item } as unknown as EventEnvelope;

/** Routes every event to `channel` and announces one inbox item; the deliveries reported. */
async function announce(channel: Channel) {
  db.repos.config.put({
    notifications: { routes: Object.fromEntries(NOTIFY_EVENTS.map((e) => [e, [channel]])) },
  } as never);
  const reports: [string, { ok: boolean; error?: string }][] = [];
  const push = new PushService({
    repos: db.repos,
    vault,
    onDelivery: (name, outcome) => reports.push([name, outcome]),
  });
  Object.assign(push, { [channel]: sender(channel) });
  await push.onEvent(event);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  return reports;
}

describe.each(CHANNELS)('%s with an external secret ref', (channel) => {
  beforeEach(() => addRow(channel));

  it('sends a routed notification with the value read from the backend', async () => {
    expect(await announce(channel)).toEqual([[channel, { ok: true }]]);
    expect(sent.map((s) => s.cfg.auth.secret)).toEqual([VALUE]);
  });

  it('a backend that is down is a failed delivery, and the test message shows its error', async () => {
    vault.down.add(REF);
    expect(await announce(channel)).toEqual([[channel, { ok: false, error: DOWN }]]);
    expect(await sender(channel).test()).toEqual({ ok: false, error: DOWN });
    expect(sent).toEqual([]);
  });
});

describe('Slack with an external app token', () => {
  beforeEach(() => addRow('slack', { app_token: APP_REF }));

  it('sends answer buttons when it can be read', async () => {
    await sender('slack').send({ title: 't', body: 'b', url: '/', urgency: 'normal' }, item);
    expect(sent).toMatchObject([{ actions: 1, cfg: { auth: { extra: { app_token: VALUE } } } }]);
  });

  it('still sends the message, without buttons, when it cannot', async () => {
    vault.down.add(APP_REF);
    await sender('slack').send({ title: 't', body: 'b', url: '/', urgency: 'normal' }, item);
    expect(sent).toMatchObject([{ actions: 0, cfg: { auth: { extra: {} } } }]);
  });
});

describe("the nodes' master-down alert", () => {
  it('gets the channel as soon as its external ref has been read', async () => {
    addRow('ntfy');
    const refresh = vi.fn();
    const source = watchdogChannel(sender('ntfy') as NtfyChannel, refresh);
    expect(source()).toBeNull();
    expect(source()).toBeNull(); // a second node while the ref is being read
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(source()).toMatchObject({ topic: 'alerts', authorization: `Bearer ${VALUE}` });
  });

  it('does not refresh while the backend is down, and tries again on the next build', async () => {
    addRow('telegram');
    vault.down.add(REF);
    const refresh = vi.fn();
    const source = watchdogChannel(sender('telegram') as TelegramChannel, refresh);
    expect(source()).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(refresh).not.toHaveBeenCalled();
    vault.down.clear();
    expect(source()).toBeNull();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(source()).toMatchObject({ token: VALUE, chatId: '42' });
  });
});
