// A node of v0.5.3 sends image labels at any length: its inventory is stored clipped and the channel stays open
// (VM-2919: one label of 1590 characters closed the channel with 4400 after every reconnect).
import { PROTOCOL_VERSION } from '@vibem/shared';
import { expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: number[] = [];
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number): void {
    this.closed.push(code ?? 0);
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

it('stores an unclipped inventory clipped and keeps the channel open', () => {
  const mdb = memoryDb();
  const svc = new NodeService({ db: mdb, tokens: new TokenService({ repos: mdb.repos }), helloTimeoutMs: 60_000 });
  try {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.5.3', arch: 'amd64' });
    const labels = { description: 'd'.repeat(1590), ['k'.repeat(300)]: 'v' };
    const own = { labels, managed: false, project_id: null, kind: null };
    const at = '2026-12-23T18:18:05.000Z';
    sock.emit({
      type: 'inventory',
      inventory: {
        collected_at: at,
        containers: [],
        images: [{ id: 'i1', tags: ['portainer:1'], size_bytes: 1, created_at: at, containers: 0, ...own }],
        volumes: [{ name: 'v1', driver: 'local', created_at: null, ...own }],
        networks: [{ id: 'n1', name: 'net', driver: 'bridge', ...own }],
        truncated: false,
        error: null,
      },
    });
    expect(sock.closed).toEqual([]);
    expect(sock.sent.some((m) => m.type === 'error')).toBe(false);
    const inv = svc.inventory(node.id).inventory!;
    for (const o of [...inv.images, ...inv.volumes, ...inv.networks]) {
      expect(o.labels).toEqual({ description: 'd'.repeat(1024), ['k'.repeat(256)]: 'v' });
    }
    // What is no inventory at all is still refused.
    sock.emit({ type: 'inventory', inventory: 'none' });
    expect(sock.closed).toEqual([4400]);
  } finally {
    svc.stop();
    mdb.close();
  }
});
