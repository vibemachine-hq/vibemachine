// Cordon reasons (task VM-450): the master lifts its own protocol cordon on a compatible hello; the owner's cordon
// survives reconnects and mismatches; uncordon lifts any; leaving `cordoned` clears the reason.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { HealthEvents, nodeOfflineKey } from '../inbox/health-events.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: number[] = [];
  private msg: ((d: unknown) => void)[] = [];
  private gone: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number): void {
    this.closed.push(code ?? 0);
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    else this.gone.push(listener);
    return this;
  }
  /** The connection drops (the node reconnects later). */
  drop(): void {
    for (const l of this.gone) l(undefined);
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
    // The refused node is disconnected and never sent a heartbeat: uncordoned, it is offline, not ready (VM-557).
    expect(svc.uncordon(node.id)).toMatchObject({ status: 'unreachable', cordon_reason: null });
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

describe('cordon of an offline node (task VM-557)', () => {
  let clock: number;
  let events: EventBus;
  let offline: MasterDatabase;
  let nodes: NodeService;
  const T0 = Date.parse('2026-12-03T12:00:00.000Z');
  const beat = (id: string) =>
    (nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(id, {
      at: new Date(clock).toISOString(),
      cpu: 5,
      load: [0.1, 0.1, 0.1],
      ram: { total_mb: 8000, free_mb: 6000 },
      disk: { total_mb: 100_000, free_mb: 60_000 },
    });
  const item = (id: string) => offline.repos.inbox.list({}).filter((i) => i.dedup_key === nodeOfflineKey(id));
  const resolvedSummaries = () =>
    offline.repos.events.list({ types: ['inbox.resolved'], limit: 20 }).map((e) => e.summary);

  beforeEach(() => {
    clock = T0;
    offline = memoryDb();
    events = new EventBus({ repos: offline.repos, now: () => clock });
    const health = new HealthEvents({ repos: offline.repos, events, now: () => clock });
    events.subscribe((e) => void health.onEvent(e));
    nodes = new NodeService({
      db: offline,
      tokens: new TokenService({ repos: offline.repos }),
      events,
      helloTimeoutMs: 60_000,
      now: () => clock,
    });
  });
  afterEach(() => {
    nodes.stop();
    offline.close();
  });

  /** A node that sent one heartbeat and then went quiet: the sweep marks it offline and raises its item. */
  const goneQuiet = () => {
    const node = offline.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    offline.repos.nodes.update(node.id, { status: 'ready' });
    beat(node.id);
    clock += 5 * 60_000;
    expect(nodes.sweep().map((n) => n.name)).toEqual(['deck']);
    expect(item(node.id).map((i) => i.status)).toEqual(['open']);
    return node;
  };

  it('cordoning an offline node keeps it offline and its item open; it comes back cordoned', () => {
    const node = goneQuiet();
    expect(nodes.cordon('deck', 'owner')).toMatchObject({ status: 'unreachable', cordon_reason: 'owner' });
    expect(item(node.id).map((i) => i.status)).toEqual(['open']);
    expect(resolvedSummaries()).toEqual([]);
    // Cordoning again changes nothing.
    expect(nodes.cordon('deck', 'owner')).toMatchObject({ status: 'unreachable', cordon_reason: 'owner' });
    // The sweep leaves it alone; the next heartbeat brings it back cordoned and resolves the item truthfully.
    nodes.sweep();
    beat(node.id);
    expect(offline.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
    expect(item(node.id).map((i) => i.status)).toEqual(['resolved']);
    expect(resolvedSummaries().join('\n')).toMatch(/Node deck is offline \(recovered/);
  });

  it('uncordoning an offline node keeps it offline: no ready, no new item, no recovered event', () => {
    const node = goneQuiet();
    nodes.cordon('deck', 'owner');
    expect(nodes.uncordon('deck', 'owner')).toMatchObject({ status: 'unreachable', cordon_reason: null });
    expect(item(node.id).map((i) => i.status)).toEqual(['open']);
    expect(resolvedSummaries()).toEqual([]);
    beat(node.id);
    expect(offline.repos.nodes.get(node.id)).toMatchObject({ status: 'ready' });
  });

  it('a node that greeted but has no heartbeat yet is not offline while reconnecting (VM-715)', async () => {
    const node = offline.repos.nodes.create({ name: 'fresh', arch: 'arm64' });
    offline.repos.nodes.update(node.id, { status: 'ready' });
    expect(nodes.shownStatus(nodes.load('fresh'))).toBe('unreachable');
    const sock = new FakeSocket();
    nodes.attach(node.id, sock);
    sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'arm64' });
    await flush();
    expect(nodes.connected(node.id)).toBe(true);
    // Connected without a heartbeat yet: shown ready (VM-2375).
    expect(nodes.shownStatus(nodes.load('fresh'))).toBe('ready');
    nodes.cordon('fresh', 'owner');
    // Its connection drops a few seconds after the hello, before the first heartbeat landed.
    sock.drop();
    expect(nodes.connected(node.id)).toBe(false);
    clock += 4_000;
    expect(offline.repos.nodes.get(node.id)?.last_heartbeat ?? null).toBeNull();
    expect(nodes.uncordon('fresh', 'owner')).toMatchObject({ status: 'ready' });
    expect(nodes.sweep()).toEqual([]);
    // Gone for longer than the limit with no heartbeat: offline, as with a stale heartbeat.
    clock += 60_000;
    expect(nodes.sweep().map((n) => n.name)).toEqual(['fresh']);
    nodes.cordon('fresh', 'owner');
    expect(nodes.uncordon('fresh', 'owner')).toMatchObject({ status: 'unreachable' });
  });

  it('uncordoning a node cordoned while online whose heartbeat went stale marks it offline, not ready', () => {
    const node = offline.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    offline.repos.nodes.update(node.id, { status: 'ready' });
    beat(node.id);
    nodes.cordon('pi', 'owner');
    // Stale before the next sweep found it (a cordoned node is swept too since VM-1278).
    clock += 5 * 60_000;
    expect(nodes.uncordon('pi', 'owner')).toMatchObject({ status: 'unreachable' });
    expect(item(node.id).map((i) => i.status)).toEqual(['open']);
    // With a fresh heartbeat it is ready at once.
    beat(node.id);
    nodes.cordon('pi', 'owner');
    expect(nodes.uncordon('pi', 'owner')).toMatchObject({ status: 'ready' });
  });
});

// Found by the core bug hunt VM-2222: the master's protocol cordon replaced the owner's when the node was offline or
// still draining, and the node's update then put it back into service.
describe('out of service while the master is updated (task VM-2364)', () => {
  let clock: number;
  let id: string;
  let db: MasterDatabase;
  let nodes: NodeService;

  const state = () => {
    const n = db.repos.nodes.get(id)!;
    return { status: n.status, reason: n.cordon_reason ?? null };
  };
  const greet = (proto: number) => {
    const sock = new FakeSocket();
    nodes.attach(id, sock);
    sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
    return sock;
  };
  /** Connected with the current protocol, one heartbeat sent. */
  const online = () => {
    const sock = greet(PROTOCOL_VERSION);
    sock.emit({ type: 'heartbeat', heartbeat: { at: new Date(clock).toISOString(), cpu: 5 } });
    return sock;
  };
  const switchOff = (sock: FakeSocket) => {
    sock.drop();
    clock += 3_600_000;
    nodes.sweep();
  };
  /** The old node is refused and its connection closed. */
  const refused = () => greet(OLD).drop();

  beforeEach(() => {
    clock = Date.parse('2026-12-22T12:00:00.000Z');
    db = memoryDb();
    nodes = new NodeService({
      db,
      tokens: new TokenService({ repos: db.repos }),
      events: new EventBus({ repos: db.repos, now: () => clock }),
      helloTimeoutMs: 60_000,
      now: () => clock,
    });
    id = db.repos.nodes.create({ name: 'pi', arch: 'arm64' }).id;
  });
  afterEach(() => {
    nodes.stop();
    db.close();
  });

  it('control: a drained node that was only switched off comes back drained', () => {
    const sock = online();
    nodes.drain('pi', 'owner');
    switchOff(sock);
    expect(state()).toEqual({ status: 'unreachable', reason: 'drain' });
    greet(PROTOCOL_VERSION);
    expect(state()).toEqual({ status: 'cordoned', reason: 'drain' });
  });

  it('control: a node nobody cordoned that was switched off is ready after its update', () => {
    switchOff(online());
    refused();
    expect(state()).toEqual({ status: 'cordoned', reason: 'protocol_mismatch' });
    greet(PROTOCOL_VERSION);
    expect(state()).toEqual({ status: 'ready', reason: null });
  });

  it.each(['drain', 'owner'] as const)(
    'a node switched off after a %s stays out of service after its update',
    (how) => {
      const sock = online();
      if (how === 'drain') nodes.drain('pi', 'owner');
      else nodes.cordon('pi', 'owner');
      switchOff(sock);
      refused();
      expect(state()).toEqual({ status: 'cordoned', reason: how });
      greet(PROTOCOL_VERSION);
      expect(state()).toEqual({ status: 'cordoned', reason: how });
    },
  );

  it('a node that was still draining when the master was updated stays drained', () => {
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    online();
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: id,
    });
    expect(nodes.drain('pi', 'owner').status).toBe('draining');
    refused();
    expect(state()).toEqual({ status: 'cordoned', reason: 'drain' });
    db.repos.runs.update(run.id, { status: 'succeeded' });
    online();
    nodes.sweep();
    expect(state()).toEqual({ status: 'cordoned', reason: 'drain' });
  });

  it('a cordoned node that keeps being refused stays cordoned; it is offline once it stops trying', () => {
    const sock = online();
    nodes.cordon('pi', 'owner');
    switchOff(sock);
    const before = db.repos.events.list({ types: ['node.status'], limit: 50 }).length;
    for (let i = 0; i < 10; i++) {
      refused();
      clock += 70_000;
      expect(nodes.sweep()).toEqual([]);
      expect(state()).toEqual({ status: 'cordoned', reason: 'owner' });
    }
    // One event for its return, none for the further tries.
    expect(db.repos.events.list({ types: ['node.status'], limit: 50 }).length).toBe(before + 1);
    clock += 5 * 60_000;
    nodes.sweep();
    expect(state()).toEqual({ status: 'unreachable', reason: 'owner' });
  });
});
