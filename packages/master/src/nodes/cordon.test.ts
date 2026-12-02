// Cordon reasons (task VM-450): the master lifts its own protocol cordon on a compatible hello; the owner's cordon
// survives reconnects and mismatches; uncordon lifts any; leaving `cordoned` clears the reason.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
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

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let mdb: MasterDatabase;
let svc: NodeService;
const statusEvents = () =>
  mdb.repos.events
    .list({ types: ['node.status'], limit: 50 })
    .reverse()
    .map((e) => [e.actor, e.summary]);

beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

const OLD = PROTOCOL_VERSION - 2;

async function hello(nodeId: string, proto: number): Promise<FakeSocket> {
  const sock = new FakeSocket();
  svc.attach(nodeId, sock);
  sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  await flush();
  return sock;
}

describe('cordon reasons (task VM-450)', () => {
  it('an incompatible hello cordons (protocol_mismatch); a compatible one lifts it', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const bad = await hello(node.id, OLD);
    expect(bad.closed).toEqual([4426]);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'protocol_mismatch' });
    // The node is updated and reconnects.
    const good = await hello(node.id, PROTOCOL_VERSION);
    expect(good.sent.some((m) => m.type === 'welcome')).toBe(true);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'ready', cordon_reason: null });
    expect(statusEvents()).toEqual([
      ['system', `node deck cordoned: protocol ${OLD} ≠ ${PROTOCOL_VERSION}`],
      ['system', `node deck is back: protocol ${PROTOCOL_VERSION}`],
    ]);
    // N-1 is compatible too.
    const n1 = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    await hello(n1.id, OLD);
    await hello(n1.id, PROTOCOL_VERSION - 1);
    expect(mdb.repos.nodes.get(n1.id)).toMatchObject({ status: 'ready', cordon_reason: null });
  });

  it("the owner's cordon survives a reconnect and a protocol mismatch; uncordon lifts it", async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    await hello(node.id, PROTOCOL_VERSION);
    expect(svc.cordon('pi', 'owner')).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    await hello(node.id, PROTOCOL_VERSION);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    await hello(node.id, OLD);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    await hello(node.id, PROTOCOL_VERSION);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    expect(svc.uncordon('pi', 'controller:global')).toMatchObject({ status: 'ready', cordon_reason: null });
    expect(statusEvents()).toEqual([
      ['owner', 'node pi cordoned by owner'],
      ['controller:global', 'node pi uncordoned by controller:global (was cordoned: owner)'],
    ]);
  });

  it('uncordon lifts a protocol cordon by hand; cordon over it makes it the owner’s; others stay untouched', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    await hello(node.id, OLD);
    expect(svc.uncordon(node.id)).toMatchObject({ status: 'ready', cordon_reason: null });
    await hello(node.id, OLD);
    expect(svc.cordon(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    await hello(node.id, PROTOCOL_VERSION);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('cordoned');
    // Cordoning twice changes nothing; uncordoning a ready or unreachable node changes nothing.
    const versionBefore = mdb.repos.nodes.get(node.id)!.version;
    expect(svc.cordon(node.id).version).toBe(versionBefore);
    const other = mdb.repos.nodes.create({ name: 'off', arch: 'arm64', status: 'unreachable' });
    expect(svc.uncordon(other.id)).toMatchObject({ status: 'unreachable' });
    // An update's cordon is not lifted by a hello (its updater lifts it).
    const upd = mdb.repos.nodes.create({ name: 'upd', arch: 'arm64' });
    mdb.repos.nodes.update(upd.id, { status: 'cordoned', cordon_reason: 'auto_update' });
    await hello(upd.id, PROTOCOL_VERSION);
    expect(mdb.repos.nodes.get(upd.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'auto_update' });
    expect(() => svc.uncordon('nope')).toThrow(/not found/);
  });

  it('any status other than cordoned clears the reason in the repository', () => {
    const node = mdb.repos.nodes.create({ name: 'n', arch: 'arm64' });
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'owner' });
    expect(mdb.repos.nodes.update(node.id, { status: 'draining' })).toMatchObject({ cordon_reason: null });
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'owner' });
    // A patch without a status keeps it.
    expect(mdb.repos.nodes.update(node.id, { labels: { a: 'b' } })).toMatchObject({ cordon_reason: 'owner' });
  });
});
