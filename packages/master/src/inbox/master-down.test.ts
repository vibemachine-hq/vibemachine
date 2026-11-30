// Master-down watchdog, master side (task VM-144): what a node may push with (credentials only over TLS/loopback or
// with the opt-in), and the nodes' queued outages becoming one `master-down` health item.
import type { WatchdogEvent } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { MASTER_DOWN_KEY, MasterDownItems, watchdogConfig, type WatchdogConfigSources } from './master-down.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function setNotifications(n: Record<string, unknown>) {
  db.repos.config.put({ notifications: n } as never);
}

const sources = (over: Partial<WatchdogConfigSources> = {}): WatchdogConfigSources => ({
  repos: db.repos,
  ntfy: () => ({ server: 'https://ntfy.example.com', topic: 'vibem', token: null }),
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
      channels: ['ntfy', 'webpush'],
      ui_url: 'http://10.0.1.5:3100/',
      watchdog: { after_minutes: 5 },
    });
    expect(watchdogConfig(sources(), { secure: true })).toEqual({
      enabled: true,
      after_s: 300,
      ui_url: 'http://10.0.1.5:3100',
      channels: {
        ntfy: { server: 'https://ntfy.example.com', topic: 'vibem', token: null },
        telegram: null, // not in notifications.channels
        webpush: {
          vapid: { publicKey: 'pub', privateKey: 'priv' },
          subject: 'mailto:owner@vibemachine.invalid',
          subscriptions: [{ endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a' }],
        },
      },
      withheld: null,
    });
  });

  it('withholds credentials over plain HTTP unless the owner opted in; a failing source is left out', () => {
    setNotifications({ channels: ['ntfy', 'telegram'] });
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
    setNotifications({ channels: ['ntfy'], watchdog: { enabled: false } });
    expect(watchdogConfig(sources(), { secure: true })).toMatchObject({
      enabled: false,
      after_s: 180,
      channels: { ntfy: null, telegram: null, webpush: null },
    });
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
