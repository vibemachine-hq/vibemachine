// Master-down watchdog, master side (task VM-144): what a node may push with (credentials only over TLS/loopback or
// with the opt-in), and the nodes' queued outages becoming one `master-down` health item.
import { NodeWatchdogConfigMessage, NOTIFY_EVENTS, type WatchdogEvent, type WatchdogTarget } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import {
  MASTER_DOWN_KEY,
  MasterDownItems,
  watchdogConfig,
  watchdogTarget,
  watchdogTargets,
  type WatchdogConfigSources,
} from './master-down.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function setNotifications(n: Record<string, unknown>) {
  db.repos.config.put({ notifications: n } as never);
}

/** A notification table that names `on` (in that order) on its first row and nothing else (VM-1734). */
const table = (on: string[]) => Object.fromEntries(NOTIFY_EVENTS.map((e, i) => [e, i === 0 ? on : []]));

const sources = (over: Partial<WatchdogConfigSources> = {}): WatchdogConfigSources => ({
  repos: db.repos,
  ntfy: () => ({ server: 'https://ntfy.example.com', topic: 'vibem', authorization: null }),
  telegram: () => ({ token: '1:x', chatId: '42' }),
  webpush: () => ({
    vapid: { publicKey: 'pub', privateKey: 'priv' },
    subject: 'mailto:owner@vibemachine.invalid',
    subscriptions: [{ endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a' }],
  }),
  allowInsecure: false,
  ...over,
});

const event = (over: Partial<WatchdogEvent> = {}): WatchdogEvent => ({
  id: 'wd-1',
  kind: 'master_unreachable',
  started_at: '2026-11-30T10:00:00.000Z',
  detected_at: '2026-11-30T10:03:00.000Z',
  ended_at: '2026-11-30T10:42:00.000Z',
  reason: 'disconnected (1006 connect failed)',
  pushed: ['ntfy'],
  errors: [],
  ...over,
});

describe('watchdogConfig', () => {
  it('hands the enabled, configured channels to a secure node channel', () => {
    setNotifications({
      routes: table(['ntfy', 'webpush']),
      ui_url: 'http://10.0.1.5:3100/',
      watchdog: { after_minutes: 5 },
    });
    expect(watchdogConfig(sources(), { secure: true })).toEqual({
      enabled: true,
      after_s: 300,
      ui_url: 'http://10.0.1.5:3100',
      channels: {
        ntfy: { server: 'https://ntfy.example.com', topic: 'vibem', token: null },
        telegram: null, // no row of the notification table names it
        webpush: {
          vapid: { publicKey: 'pub', privateKey: 'priv' },
          subject: 'mailto:owner@vibemachine.invalid',
          subscriptions: [{ endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a' }],
        },
      },
      integrations: [
        { name: 'ntfy', provider: 'ntfy', server: 'https://ntfy.example.com', topic: 'vibem', authorization: null },
      ],
      withheld: null,
    });
  });

  it('hands the enabled notify integrations by name, with their own credentials (VM-1354)', () => {
    setNotifications({ routes: table(['telegram', 'ntfy-phone', 'webpush', 'tg-ops', 'slack-x', 'ntfy-off', 'ntfy']) });
    const targets: Record<string, WatchdogTarget> = {
      'ntfy-phone': {
        name: 'ntfy-phone',
        provider: 'ntfy',
        server: 'https://phone.example.com',
        topic: 'alerts',
        authorization: 'Basic dTpw',
      },
      'tg-ops': { name: 'tg-ops', provider: 'telegram', token: '2:y', chat_id: '-100' },
    };
    const cfg = watchdogConfig(
      sources({
        ntfy: () => ({ server: 'https://ntfy.example.com', topic: 'vibem', authorization: 'Bearer tk' }),
        integration: (name) => targets[name] ?? null,
      }),
      { secure: true },
    );
    // In the order of the notification table; the built-in channels under their own names.
    expect(cfg.integrations).toEqual([
      { name: 'telegram', provider: 'telegram', token: '1:x', chat_id: '42' },
      targets['ntfy-phone'],
      targets['tg-ops'],
      {
        name: 'ntfy',
        provider: 'ntfy',
        server: 'https://ntfy.example.com',
        topic: 'vibem',
        authorization: 'Bearer tk',
      },
    ]);
    // Nodes before VM-1354 keep the per-channel slots.
    expect(cfg.channels.ntfy).toEqual({ server: 'https://ntfy.example.com', topic: 'vibem', token: 'tk' });
    expect(NodeWatchdogConfigMessage.parse({ type: 'watchdog.config', ...cfg }).integrations).toHaveLength(4);
    // Plain HTTP: none of them.
    expect(watchdogConfig(sources({ integration: (n) => targets[n] ?? null }), { secure: false }).integrations).toEqual(
      [],
    );
  });

  it('hands the built-in ntfy channel a Basic login as it is, and nothing to the token slot (VM-2398)', () => {
    setNotifications({ routes: table(['ntfy']) });
    const ntfy = { server: 'https://ntfy.example.com', topic: 'vibem', authorization: 'Basic dTpw' };
    const cfg = watchdogConfig(sources({ ntfy: () => ntfy }), { secure: true });
    expect(cfg.integrations).toEqual([{ name: 'ntfy', provider: 'ntfy', ...ntfy }]);
    expect(cfg.channels.ntfy).toBeNull();
  });

  it('withholds credentials over plain HTTP unless the owner opted in; a failing source is left out', () => {
    setNotifications({ routes: table(['ntfy', 'telegram']) });
    const plain = watchdogConfig(sources(), { secure: false });
    expect(plain.channels).toEqual({ ntfy: null, telegram: null, webpush: null });
    expect(plain.withheld).toMatch(/plain HTTP/);
    expect(plain.enabled).toBe(true);
    const optIn = watchdogConfig(
      sources({
        allowInsecure: true,
        telegram: () => {
          throw new Error('vault locked');
        },
      }),
      { secure: false },
    );
    expect(optIn.channels.ntfy).not.toBeNull();
    expect(optIn.channels.telegram).toBeNull();
    expect(optIn.withheld).toBeNull();
  });

  it('sends nothing secret while the watchdog is off', () => {
    setNotifications({ routes: table(['ntfy']), watchdog: { enabled: false } });
    expect(watchdogConfig(sources(), { secure: true })).toMatchObject({
      enabled: false,
      after_s: 180,
      channels: { ntfy: null, telegram: null, webpush: null },
    });
  });
});

describe('watchdogTarget (VM-1354)', () => {
  type Row = {
    name: string;
    provider: string;
    kinds: string[];
    source: string;
    enabled: boolean;
    url: string | null;
    settings: Record<string, unknown>;
    auth: { method: string; secret: string | null; username: string | null; extra: Record<string, string> };
  };
  const row = (over: Partial<Row> & Pick<Row, 'name' | 'provider'>): Row => ({
    kinds: ['notify'],
    source: 'owner',
    enabled: true,
    url: null,
    settings: {},
    auth: { method: 'none', secret: null, username: null, extra: {} },
    ...over,
  });
  const rows = [
    row({ name: 'ntfy-phone', provider: 'ntfy', url: 'https://phone.example.com/', settings: { topic: 'alerts' } }),
    row({
      name: 'ntfy-basic',
      provider: 'ntfy',
      url: 'https://phone.example.com',
      settings: { topic: 'a' },
      auth: { method: 'basic', secret: 'pw-ref', username: 'u', extra: {} },
    }),
    row({
      name: 'tg-ops',
      provider: 'telegram',
      settings: { chat_id: -100 },
      auth: { method: 'token', secret: 'tg-ref', username: null, extra: {} },
    }),
    row({ name: 'ntfy-off', provider: 'ntfy', enabled: false, url: 'https://x.example.com', settings: { topic: 't' } }),
    row({ name: 'ntfy-notopic', provider: 'ntfy', url: 'https://x.example.com' }),
    row({ name: 'slack-x', provider: 'slack', auth: { method: 'token', secret: 's', username: null, extra: {} } }),
    row({ name: 'ntfy', provider: 'ntfy', source: 'migrated', url: 'https://ntfy.sh', settings: { topic: 't' } }),
  ];
  const repos = { integrations: { byName: (n: string) => rows.find((r) => r.name === n) } } as never;
  const revealed = { 'pw-ref': 'pw', 'tg-ref': '3:z' } as Record<string, string>;
  const integrations = {
    adapterConfig: (r: never) => {
      const x = r as Row;
      return { ...x, auth: { ...x.auth, secret: x.auth.secret ? revealed[x.auth.secret]! : null } } as never;
    },
  };

  it('answers ntfy and Telegram rows the owner added, with resolved credentials; nothing else', () => {
    const t = (name: string) => watchdogTarget(repos, integrations, name);
    expect(t('ntfy-phone')).toEqual({
      name: 'ntfy-phone',
      provider: 'ntfy',
      server: 'https://phone.example.com',
      topic: 'alerts',
      authorization: null,
    });
    expect(t('ntfy-basic')).toMatchObject({ authorization: `Basic ${Buffer.from('u:pw').toString('base64')}` });
    expect(t('tg-ops')).toEqual({ name: 'tg-ops', provider: 'telegram', token: '3:z', chat_id: '-100' });
    for (const name of ['ntfy-off', 'ntfy-notopic', 'slack-x', 'ntfy', 'missing']) expect(t(name)).toBeNull();
  });

  it('an external ref not read yet is read, then the nodes get the integration (VM-2899)', async () => {
    const read = new Set<string>();
    let down = true;
    const prepare = vi.fn(async (r: never) => {
      await Promise.resolve();
      if (down) throw new Error('connect ECONNREFUSED');
      read.add((r as Row).name);
    });
    const external = {
      adapterConfig: (r: never) => {
        if ((r as Row).auth.secret && !read.has((r as Row).name)) throw new Error('is being read: retry in a moment');
        return integrations.adapterConfig(r);
      },
      prepare,
    };
    const refresh = vi.fn();
    const t = watchdogTargets(repos, external, refresh);
    expect(t('tg-ops')).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(refresh).not.toHaveBeenCalled(); // the backend is down: the next build tries again
    down = false;
    expect(t('tg-ops')).toBeNull();
    expect(t('tg-ops')).toBeNull(); // a second node meanwhile
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(t('tg-ops')).toMatchObject({ provider: 'telegram', token: '3:z' });
    // Nothing to read for these.
    for (const name of ['ntfy-off', 'slack-x', 'ntfy', 'missing']) expect(t(name)).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});

describe('MasterDownItems', () => {
  it('raises one health item for the outage, appends later reports, ignores repeated ones', () => {
    const node = db.repos.nodes.create({ name: 'pi-1', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const other = db.repos.nodes.create({ name: 'pi-2', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const published: string[] = [];
    const items = new MasterDownItems({
      repos: db.repos,
      events: {
        publish: (e) => {
          published.push(e.type);
          return e as never;
        },
      },
    });
    const item = items.record(node.id, [event()])!;
    expect(item).toMatchObject({
      type: 'health',
      dedup_key: MASTER_DOWN_KEY,
      title: 'The master was unreachable for 42 min',
      urgency: 'low', // the node already pushed it on ntfy: no second push
      status: 'open',
      node_id: node.id,
      created_by: 'system',
    });
    expect(item.context).toContain(
      '- Node pi-1: no master from 2026-11-30 10:00 to 2026-11-30 10:42 UTC (42 min); alerted via ntfy. Last error: ' +
        'disconnected (1006 connect failed)',
    );
    expect(published).toEqual(['inbox.created']);

    // The same report again (the ack was lost) changes nothing; another node's report is appended.
    expect(items.record(node.id, [event()])!.context).toBe(item.context);
    const appended = items.record(other.id, [
      event({ id: 'wd-2', pushed: ['local'], errors: ['telegram: ECONNREFUSED'] }),
    ])!;
    expect(appended.id).toBe(item.id);
    expect(appended.context).toContain(
      '- Node pi-2: no master from 2026-11-30 10:00 to 2026-11-30 10:42 UTC (42 min); no push channel reached you ' +
        '(node log only); failed: telegram: ECONNREFUSED.',
    );
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(1);
    expect(published).toEqual(['inbox.created']);
  });

  it('is normal urgency (the master pushes it) when no node reached a push channel', () => {
    const node = db.repos.nodes.create({ name: 'pi-1', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const item = new MasterDownItems({ repos: db.repos }).record(node.id, [event({ pushed: ['local'] })]);
    expect(item).toMatchObject({ urgency: 'normal' });
    expect(new MasterDownItems({ repos: db.repos }).record(node.id, [])).toBeNull();
  });
});
