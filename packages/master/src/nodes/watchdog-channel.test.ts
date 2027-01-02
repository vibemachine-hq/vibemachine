/**
 * Task VM-144: the node channel side of the master-down watchdog. A protocol-27 node gets `watchdog.config` after
 * `welcome` (with what the channel may carry) and again on `refreshWatchdog`; a protocol-26 node gets nothing it would
 * reject. Reported outages go to the hook and are acknowledged.
 */
import { PROTOCOL_VERSION, WATCHDOG_PROTOCOL, type WatchdogEvent, watchdogReport } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { MasterDownItems } from '../inbox/master-down.js';
import { NodeService, type NodeChannelInfo, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {}
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
  types(): unknown[] {
    return this.sent.map((m) => m.type);
  }
}

const EVENT: WatchdogEvent = {
  id: 'wd-1',
  kind: 'master_unreachable',
  started_at: '2026-11-30T10:00:00.000Z',
  detected_at: '2026-11-30T10:03:00.000Z',
  ended_at: '2026-11-30T10:20:00.000Z',
  reason: 'disconnected (1006)',
  pushed: ['ntfy'],
  errors: [],
};

let mdb: MasterDatabase;
let svc: NodeService;
beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({ db: mdb, tokens: new TokenService({ repos: mdb.repos }), helloTimeoutMs: 60_000 });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('watchdog on the node channel (task VM-144)', () => {
  it('sends the settings to protocol-27 nodes after welcome and on refresh; stores and acknowledges outages', () => {
    const channels: NodeChannelInfo[] = [];
    const reported: [string, WatchdogEvent[]][] = [];
    svc.watchdog = {
      config: (_id, channel) => {
        channels.push(channel);
        return {
          enabled: true,
          after_s: 180,
          ui_url: null,
          channels: { ntfy: null, telegram: null, webpush: null },
          withheld: null,
        };
      },
      events: (id, events) => void reported.push([id, events]),
    };
    const node = mdb.repos.nodes.create({ name: 'n27', arch: 'arm64' });
    const s = new FakeSocket();
    svc.attach(node.id, s, { secure: true });
    s.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
    expect(s.types().slice(0, 2)).toEqual(['welcome', 'watchdog.config']);
    expect(channels).toEqual([{ secure: true }]);

    const old = mdb.repos.nodes.create({ name: 'n26', arch: 'arm64' });
    const s26 = new FakeSocket();
    svc.attach(old.id, s26);
    // A protocol-26 node is refused today (N-1 only); either way it never gets the watchdog settings.
    s26.emit({ type: 'hello', proto: WATCHDOG_PROTOCOL - 1, vibem_version: '0.4.0', arch: 'arm64' });
    svc.refreshWatchdog();
    expect(s.types().filter((t) => t === 'watchdog.config')).toHaveLength(2);
    expect(s26.types()).not.toContain('watchdog.config');

    s.emit({ type: 'watchdog.events', events: [EVENT] });
    expect(reported).toEqual([[node.id, [EVENT]]]);
    expect(s.sent.at(-1)).toEqual({ type: 'watchdog.ack', ids: ['wd-1'] });
  });

  const names = [...Array.from({ length: 20 }, (_, i) => `${i}`.padStart(64, 'n')), 'webpush'];
  it.each([
    ['a node before VM-2956', { ...EVENT, pushed: names }],
    ['a node since VM-2956', watchdogReport({ ...EVENT, pushed: names })],
  ])('21 channels with 64-character names become the health item: %s (VM-2956)', (_node, event) => {
    const items = new MasterDownItems({ repos: mdb.repos });
    svc.watchdog = { config: () => null, events: (id, events) => void items.record(id, events) };
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const s = new FakeSocket();
    svc.attach(node.id, s);
    s.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
    s.emit({ type: 'watchdog.events', events: [event] });
    expect(s.sent.at(-1)).toEqual({ type: 'watchdog.ack', ids: ['wd-1'] });
    const [item] = mdb.repos.inbox.list({ type: 'health' });
    expect(item).toMatchObject({ dedup_key: 'master-down', urgency: 'low' });
    expect(item!.context).toContain(`alerted via ${names.join(', ')}.`);
  });

  it('a failing store leaves the outage unacknowledged (the node reports it again)', () => {
    svc.watchdog = {
      config: () => null,
      events: () => {
        throw new Error('database is locked');
      },
    };
    const node = mdb.repos.nodes.create({ name: 'n27', arch: 'arm64' });
    const s = new FakeSocket();
    svc.attach(node.id, s);
    s.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
    expect(s.types()).toEqual(['welcome']); // config null: nothing sent
    s.emit({ type: 'watchdog.events', events: [EVENT] });
    expect(s.types()).not.toContain('watchdog.ack');
  });
});
