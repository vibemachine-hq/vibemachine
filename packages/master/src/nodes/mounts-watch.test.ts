/**
 * Task VM-226: the master names a node's configured mount sources (`mounts.watch`, protocol ≥ 32) after `welcome` and on
 * every mount change; the node's heartbeat answers with their presence, which the master stores for placement.
 */
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { NodeService, type NodeSocket } from './service.js';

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
  watches(): unknown[] {
    return this.sent.filter((m) => m.type === 'mounts.watch').map((m) => m.sources);
  }
}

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

describe('mount sources on the node channel (task VM-226)', () => {
  it('watch after welcome and on add/remove; the heartbeat presence is stored; older nodes get nothing', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    svc.addMount(node.id, { source: '/srv/datasets', target: '/data', required: true });
    const s = new FakeSocket();
    svc.attach(node.id, s, { secure: true });
    s.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
    expect(s.watches()).toEqual([['/srv/datasets']]);
    svc.addMount(node.id, { source: '/mnt/usb', target: '/usb' });
    const removed = svc.removeMount(node.id, '/srv/datasets');
    expect(removed.mounts?.map((m) => m.source)).toEqual(['/mnt/usb']);
    expect(s.watches()).toEqual([['/srv/datasets'], ['/srv/datasets', '/mnt/usb'], ['/mnt/usb']]);

    s.emit({
      type: 'heartbeat',
      heartbeat: {
        at: new Date().toISOString(),
        mount_sources: [{ source: '/mnt/usb', present: false, problem: 'source /mnt/usb is missing on this node' }],
      },
    });
    expect(mdb.repos.nodes.get(node.id)!.last_heartbeat?.mount_sources).toEqual([
      { source: '/mnt/usb', present: false, problem: 'source /mnt/usb is missing on this node' },
    ]);

    // A protocol-31 node would reject the unknown message: it gets none.
    const old = mdb.repos.nodes.create({ name: 'old', arch: 'arm64' });
    svc.addMount(old.id, { source: '/srv/x', target: '/x' });
    const s31 = new FakeSocket();
    svc.attach(old.id, s31);
    s31.emit({ type: 'hello', proto: 31, vibem_version: '0.4.0', arch: 'arm64' });
    expect(s31.sent.map((m) => m.type)).toContain('welcome');
    expect(s31.watches()).toEqual([]);
  });
});
