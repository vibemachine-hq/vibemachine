// VM-1278 (found by the backend bug hunt VM-1223): a node the owner cordoned while it still runs work (cordon = no new
// runs, active ones finish) and that then goes away is marked `unreachable` like any other node, so sweepLost reports
// its runs lost after the grace (VM-4). The cordon is kept as the reason and applies again when the node comes back
// (VM-557). A node under one of the master's own protocol and update cordons stays `cordoned`, but its runs are lost after
// the same grace (VM-2359).
import type { Node } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeService } from './service.js';

let mdb: MasterDatabase;
let svc: NodeService;
let clock: number;
let lostReports: string[];

const beat = (id: string) =>
  (svc as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(id, {
    at: new Date(clock).toISOString(),
    cpu: 5,
    load: [0.1, 0.1, 0.1],
    ram: { total_mb: 8192, free_mb: 6000 },
    disk: { total_mb: 100_000, free_mb: 60_000 },
  });

const readyNode = (name: string): Node => {
  const node = mdb.repos.nodes.create({ name, arch: 'amd64' });
  mdb.repos.nodes.update(node.id, {
    status: 'ready',
    last_heartbeat: { at: new Date(clock).toISOString(), cpus: 4, ram: { total_mb: 8192, free_mb: 6000 } },
  } as never);
  return node;
};

const state = (id: string) => {
  const n = mdb.repos.nodes.get(id)!;
  return { status: n.status, cordon_reason: n.cordon_reason ?? null, lostReported: lostReports.includes(n.name) };
};

beforeEach(() => {
  clock = Date.parse('2026-12-08T10:00:00Z');
  lostReports = [];
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    now: () => clock,
  });
  svc.runReports = {
    status: () => undefined,
    exit: () => undefined,
    lost: () => undefined,
    unreachable: (node: Node) => lostReports.push(node.name),
  };
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

it('the runs of a cordoned node that went away are lost after the grace; it comes back cordoned', () => {
  const node = readyNode('deck');
  // The owner cordons it while a run is active (no new runs; the active one should finish).
  svc.cordon(node.id, 'owner');
  expect(mdb.repos.nodes.get(node.id)?.status).toBe('cordoned');
  // Then the node dies: no heartbeat for an hour (unreachable after 60 s, runs lost after the grace).
  clock += 60 * 60_000;
  svc.sweep();
  expect(state(node.id)).toEqual({ status: 'unreachable', cordon_reason: 'owner', lostReported: true });
  const summaries = mdb.repos.events.list({ types: ['node.status'], limit: 10 }).map((e) => e.summary);
  expect(summaries[0]).toBe('node deck is unreachable (no heartbeat) (cordoned: owner; applies when it is back)');
  // It comes back: still cordoned by the owner, not ready.
  clock += 60_000;
  beat(node.id);
  expect(state(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
});

it('a node a drain left cordoned goes unreachable too and comes back cordoned by the drain', () => {
  const node = readyNode('pi');
  expect(svc.drain(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
  clock += 60 * 60_000;
  svc.sweep();
  expect(state(node.id)).toEqual({ status: 'unreachable', cordon_reason: 'drain', lostReported: true });
  beat(node.id);
  expect(state(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
});

it('a cordon without a recorded reason is kept as the owner’s while offline', () => {
  const node = readyNode('old');
  mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: null });
  clock += 60 * 60_000;
  svc.sweep();
  expect(state(node.id)).toEqual({ status: 'unreachable', cordon_reason: 'owner', lostReported: true });
  beat(node.id);
  expect(state(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'owner' });
});

const OWN_CORDONS = ['protocol_mismatch', 'image_update', 'auto_update', 'update_plan'] as const;

it.each(OWN_CORDONS)(
  'a silent node the master cordoned (%s) stays cordoned; its runs are lost after the grace',
  (reason) => {
    const node = readyNode('own');
    mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: reason });
    clock += 9 * 60_000;
    expect(svc.sweep()).toEqual([]);
    expect(state(node.id)).toEqual({ status: 'cordoned', cordon_reason: reason, lostReported: false });
    clock += 2 * 60_000;
    expect(svc.sweep()).toEqual([]);
    expect(state(node.id)).toEqual({ status: 'cordoned', cordon_reason: reason, lostReported: true });
  },
);

it('a node the master cordoned that still sends heartbeats keeps its runs', () => {
  const node = readyNode('busy');
  mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'image_update' });
  clock += 60 * 60_000;
  beat(node.id);
  svc.sweep();
  expect(state(node.id)).toEqual({ status: 'cordoned', cordon_reason: 'image_update', lostReported: false });
});

it('control: the same node not cordoned is marked unreachable and its runs reported lost', () => {
  const node = readyNode('plain');
  clock += 60 * 60_000;
  svc.sweep();
  expect(state(node.id)).toEqual({ status: 'unreachable', cordon_reason: null, lostReported: true });
  beat(node.id);
  expect(state(node.id)).toMatchObject({ status: 'ready' });
});
