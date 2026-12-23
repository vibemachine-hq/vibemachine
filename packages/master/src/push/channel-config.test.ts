// A built-in channel sends with the config of its integration row, as Test does (VM-2398, SPEC §17.44.2): ntfy with a
// user and password, Discord with a webhook token and `webhook_id`, Matrix with `room_id`.
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import type { FetchLike } from '../git/fetch.js';
import { DiscordIntegrationAdapter } from '../integrations/notify-discord.js';
import { NtfyIntegrationAdapter } from '../integrations/notify-ntfy.js';
import { MatrixIntegrationAdapter } from '../integrations/notify-matrix.js';
import { DiscordChannel } from './discord.js';
import { MatrixChannel } from './matrix.js';
import { NtfyChannel } from './ntfy.js';
import { memoryDb } from '../../test/db.js';

const PASSWORD = 'fake-ntfy-password-not-real'; // secret-scan: allow (fake)
const HOOK_TOKEN = 'fake_discord_webhook_token_not_real_0123'; // secret-scan: allow (fake)
const HOOK_ID = '123456789012345678';
const secrets: Record<string, string> = { NTFY: PASSWORD, HOOK: HOOK_TOKEN };
const vault = {
  get: (n: string) => (n in secrets ? {} : undefined),
  reveal: (n: string) => secrets[n]!,
  put: () => {},
};
const message = { title: 'Question', body: 'Which one?', url: '/inbox', urgency: 'normal' as const };

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

type Auth = { method: 'token' | 'basic'; username: string | null; secret: string };
function row(
  provider: 'ntfy' | 'discord' | 'matrix',
  url: string | null,
  auth: Auth,
  settings: Record<string, unknown>,
) {
  db.repos.integrations.create({
    name: provider,
    provider,
    kinds: ['notify'],
    url,
    auth: { ...auth, extra: {} },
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
  // What Test, the health check and an integration of another name use: the row's own config.
  return {
    id: provider,
    name: provider,
    provider,
    kinds: ['notify'],
    url,
    settings,
    auth: { ...auth, secret: secrets[auth.secret]!, extra: {} },
  } as IntegrationConfig;
}

/** An ntfy server that knows the user `phone` and no tokens. */
function ntfyServer() {
  const seen: string[] = [];
  const fetch: FetchLike = (url, init) => {
    const auth = new Headers(init.headers).get('authorization') ?? '';
    seen.push(auth);
    const path = new URL(url).pathname;
    const json = (status: number, body: object) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (path === '/v1/health') return json(200, { healthy: true });
    if (auth !== `Basic ${Buffer.from(`phone:${PASSWORD}`).toString('base64')}`)
      return json(401, { error: 'unauthorized' });
    if (path === '/v1/account') return json(200, { username: 'phone' });
    if (new Headers(init.headers).get('x-priority') === '9') return json(400, { error: 'invalid priority' });
    return json(200, {});
  };
  return { seen, adapter: new NtfyIntegrationAdapter({ fetch }) };
}

describe('built-in channels send with the config of their integration', () => {
  it('ntfy with a user and password: Test passes and a notification logs in the same way', async () => {
    const { seen, adapter } = ntfyServer();
    const cfg = row(
      'ntfy',
      'https://ntfy.example.com',
      { method: 'basic', username: 'phone', secret: 'NTFY' },
      { topic: 'alerts' },
    );
    expect(await adapter.test(cfg)).toMatchObject({ ok: true, identity: 'phone' });
    const channel = new NtfyChannel({ repos: db.repos, vault, adapter, answer: () => undefined } as never);
    seen.length = 0;
    const result = await channel.send(message).then(
      () => 'delivered',
      (err: Error) => err.message,
    );
    expect(result).toBe('delivered');
    expect(seen[0]).toMatch(/^Basic /);
    // The nodes' master-down alert gets the same login.
    expect(channel.configured()?.authorization).toBe(seen[0]);
  });

  it('discord with a webhook token and webhook_id: Test passes and a notification is posted', async () => {
    const posted: string[] = [];
    const fetch: FetchLike = (url, init) => {
      if (init.method === 'POST') posted.push(new URL(url).pathname);
      return Promise.resolve(new Response(JSON.stringify({ id: '1', name: 'alerts' }), { status: 200 }));
    };
    const adapter = new DiscordIntegrationAdapter({ fetch });
    const cfg = row('discord', null, { method: 'token', username: null, secret: 'HOOK' }, { webhook_id: HOOK_ID });
    expect(await adapter.test(cfg)).toMatchObject({ ok: true });
    const channel = new DiscordChannel({ repos: db.repos, vault, adapter } as never);
    const result = await channel.send(message).then(
      () => 'delivered',
      (err: Error) => err.message,
    );
    expect(result).toBe('delivered');
    expect(posted).toEqual([`/api/v10/webhooks/${HOOK_ID}/${HOOK_TOKEN}`]);
  });

  it('matrix with room_id is posted', async () => {
    const put: string[] = [];
    const fetch: FetchLike = (url, init) => {
      if (init.method === 'PUT') put.push(decodeURIComponent(new URL(url).pathname));
      return Promise.resolve(new Response(JSON.stringify({ event_id: '$1' }), { status: 200 }));
    };
    const auth = { method: 'token', username: null, secret: 'HOOK' } as const;
    row('matrix', 'https://matrix.example.com', auth, { room_id: '!room:example.com' });
    const adapter = new MatrixIntegrationAdapter({ fetch, txnId: () => 't1' });
    await new MatrixChannel({ repos: db.repos, vault, adapter }).send(message);
    expect(put).toEqual(['/_matrix/client/v3/rooms/!room:example.com/send/m.room.message/t1']);
  });

  it('discord with the whole webhook URL is posted', async () => {
    const posted: string[] = [];
    const fetch: FetchLike = (url, init) => {
      if (init.method === 'POST') posted.push(new URL(url).pathname);
      return Promise.resolve(new Response(JSON.stringify({ id: '1' }), { status: 200 }));
    };
    secrets.URL = `https://discord.com/api/webhooks/${HOOK_ID}/${HOOK_TOKEN}`;
    row('discord', null, { method: 'token', username: null, secret: 'URL' }, {});
    await new DiscordChannel({
      repos: db.repos,
      vault,
      adapter: new DiscordIntegrationAdapter({ fetch }),
    } as never).send(message);
    expect(posted).toHaveLength(1);
  });
});
