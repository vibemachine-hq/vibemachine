// VM-2222 (core bug hunt 2026-12-22): a cordon or drain of the owner "stays until lifted" (SPEC §3.3, VM-450), also
// while the node is offline: the sweep keeps its reason beside the status `unreachable` (VM-557, VM-1278). onHello()
// protects that reason from the master's own protocol cordon only while the status is `cordoned`. A drained node that
// was switched off, or a node still draining, that knocks with an old protocol (the master was updated meanwhile) is
// marked `protocol_mismatch` instead; once it is updated it comes back `ready` and takes runs. Expected: still cordoned.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../../../../packages/shared/src/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { NodeService, type NodeSocket } from '../../../../packages/master/src/nodes/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

class FakeSocket implements NodeSocket {
  private msg: ((d: unknown) => void)[] = [];
  private gone: ((d: unknown) => void)[] = [];
  send(): void {}
  close(): void {}
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    (event === 'message' ? this.msg : this.gone).push(listener);
    return this;
  }
  drop(): void {
    for (const l of this.gone) l(undefined);
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

const OLD = PROTOCOL_VERSION - 2;
let clock: number;
let db: MasterDatabase;
let nodes: NodeService;
let id: string;

const state = () => {
  const n = db.repos.nodes.get(id)!;
  return { status: n.status, reason: n.cordon_reason ?? null };
};
const hello = (proto: number) => {
  const sock = new FakeSocket();
  nodes.attach(id, sock);
  sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  return sock;
};
const beat = (sock: FakeSocket) =>
  sock.emit({ type: 'heartbeat', heartbeat: { at: new Date(clock).toISOString(), cpu: 5 } });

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

/** The machine is switched off; the sweep finds the node offline an hour later. */
const switchOff = (sock: FakeSocket) => {
  sock.drop();
  clock += 3_600_000;
  nodes.sweep();
};

describe('VM-2222 the owner takes a node out of service, then the master is updated', () => {
  it('control: a drained node that was only switched off comes back drained', () => {
    const sock = hello(PROTOCOL_VERSION);
    beat(sock);
    nodes.drain('pi', 'owner');
    switchOff(sock);
    expect(state()).toEqual({ status: 'unreachable', reason: 'drain' });
    hello(PROTOCOL_VERSION);
    expect(state()).toEqual({ status: 'cordoned', reason: 'drain' });
  });

  it('control: a cordoned node that stayed on keeps the cordon through the update', () => {
    beat(hello(PROTOCOL_VERSION));
    nodes.cordon('pi', 'owner');
    hello(OLD);
    hello(PROTOCOL_VERSION);
    expect(state()).toEqual({ status: 'cordoned', reason: 'owner' });
  });

  it.each(['drain', 'owner'] as const)('a node switched off after a %s stays out of service after its update', (how) => {
    const sock = hello(PROTOCOL_VERSION);
    beat(sock);
    if (how === 'drain') nodes.drain('pi', 'owner');
    else nodes.cordon('pi', 'owner');
    switchOff(sock);
    hello(OLD); // back with its old version: refused
    hello(PROTOCOL_VERSION); // updated
    expect(state()).toEqual({ status: 'cordoned', reason: how });
  });

  it('a node that was still draining when the master was updated stays drained', () => {
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    beat(hello(PROTOCOL_VERSION));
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
    hello(OLD);
    db.repos.runs.update(run.id, { status: 'succeeded' });
    beat(hello(PROTOCOL_VERSION));
    nodes.sweep();
    expect(state()).toEqual({ status: 'cordoned', reason: 'drain' });
  });
});
