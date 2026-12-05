// Master-driven node state changes keep the node's version (task VM-729): the sweep (unreachable), coming back, the
// hello's version/arch, the protocol cordon and the drain end are not edits, so an owner's open edit (If-Match) stays
// valid; owner actions (cordon, uncordon, PATCH) still bump it.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: number[] = [];
  terminated = 0;
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  // A half-open socket: close() starts a handshake that never completes, so no 'close' event fires.
  close(code?: number): void {
    this.closed.push(code ?? 0);
  }
  terminate(): void {
    this.terminated++;
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let mdb: MasterDatabase;
let svc: NodeService;
let nowMs = Date.parse('2026-12-05T12:00:00.000Z');

beforeEach(() => {
  mdb = memoryDb();
  nowMs = Date.parse('2026-12-05T12:00:00.000Z');
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    unreachableAfterMs: 60_000,
    now: () => nowMs,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

async function connect(nodeId: string, proto = PROTOCOL_VERSION, version = '0.4.1') {
  const sock = new FakeSocket();
  svc.attach(nodeId, sock);
  sock.emit({ type: 'hello', proto, vibem_version: version, arch: 'x64' });
  await flush();
  const beat = () => sock.emit({ type: 'heartbeat', heartbeat: { at: new Date(nowMs).toISOString() } });
  beat();
  await flush();
  return { sock, beat };
}

describe('node state changes by the master keep the version (VM-729)', () => {
  it('hello (version, arch), sweep to unreachable and back online leave the version as the owner saw it', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64', vibem_version: '0.4.0' });
    const seen = node.version;
    const deck = await connect(node.id);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ vibem_version: '0.4.1', version: seen });
    // Silent past the limit: the sweep marks it unreachable.
    nowMs += 70_000;
    expect(svc.sweep().map((n) => n.name)).toEqual(['deck']);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'unreachable', version: seen });
    // It reconnects and heartbeats: ready again, same version.
    await connect(node.id);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'ready', version: seen });
    // Back through a heartbeat on the same connection.
    nowMs += 70_000;
    svc.sweep();
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('unreachable');
    deck.beat();
    await flush();
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'ready', version: seen });
  });

  it('the protocol cordon and its lift keep the version; owner cordon and uncordon bump it', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const seen = node.version;
    await connect(node.id, PROTOCOL_VERSION - 2);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'protocol_mismatch' });
    expect(mdb.repos.nodes.get(node.id)!.version).toBe(seen);
    await connect(node.id);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'ready', cordon_reason: null, version: seen });
    expect(svc.cordon(node.id).version).toBe(seen + 1);
    expect(svc.uncordon(node.id).version).toBe(seen + 2);
  });

  it('a drain that ends by itself keeps the version the drain request set', () => {
    const node = mdb.repos.nodes.create({ name: 'nuc', arch: 'amd64' });
    const draining = mdb.repos.nodes.update(node.id, { status: 'draining' })!;
    expect(svc.finishDrains().map((n) => n.name)).toEqual(['nuc']);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({
      status: 'cordoned',
      cordon_reason: 'drain',
      version: draining.version,
    });
  });

  it('setState applies the cordon-reason rule of update: leaving cordoned clears the reason', () => {
    const node = mdb.repos.nodes.create({ name: 'box', arch: 'amd64' });
    mdb.repos.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'auto_update' });
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ cordon_reason: 'auto_update', version: node.version });
    mdb.repos.nodes.setState(node.id, { status: 'ready' });
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ cordon_reason: null, version: node.version });
    expect(mdb.repos.nodes.setState('nope', { status: 'ready' })).toBeUndefined();
    expect(mdb.repos.nodes.setState(node.id, {})).toMatchObject({ id: node.id });
  });
});
