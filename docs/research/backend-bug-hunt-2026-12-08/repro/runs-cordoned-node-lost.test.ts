// VM-1223 repro: a node the owner cordoned while it still runs work (cordon = no new runs, active ones finish) and that
// then goes away for good is never marked `unreachable` — NodeService.sweep only marks `ready`/`draining` nodes — so
// sweepLost (which looks only at `unreachable` nodes) never reports it and its runs stay `running` for ever: their
// tasks stay in progress, the project's stream and a max_parallel_runs slot stay taken. The same node uncordoned, or
// drained instead of cordoned, has its runs lost after the grace (VM-4).
import type { Node } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { NodeService } from '../../../../packages/master/src/nodes/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let svc: NodeService;
let clock = Date.parse('2026-12-08T10:00:00Z');
const lostReports: string[] = [];

beforeEach(() => {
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

it('the runs of a cordoned node that went away are lost after the grace like any other node', () => {
  const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' } as never);
  mdb.repos.nodes.update(node.id, {
    status: 'ready',
    last_heartbeat: { at: new Date(clock).toISOString(), cpus: 4, ram: { total_mb: 8192, free_mb: 6000 } },
  } as never);
  // The owner cordons it while a run is active (no new runs; the active one should finish).
  svc.cordon(node.id, 'owner');
  expect(mdb.repos.nodes.get(node.id)?.status).toBe('cordoned');
  // Then the node dies: no heartbeat for an hour (unreachable after 60 s, runs lost after the grace).
  clock += 60 * 60_000;
  svc.sweep();
  // Fails today: status stays 'cordoned' and no lost report — its runs stay 'running' for ever.
  expect({ status: mdb.repos.nodes.get(node.id)?.status, lostReported: lostReports.includes('deck') }).toEqual({
    status: 'unreachable',
    lostReported: true,
  });
});

it('control (passes): the same node not cordoned is marked unreachable and its runs reported lost', () => {
  const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(node.id, {
    status: 'ready',
    last_heartbeat: { at: new Date(clock).toISOString(), cpus: 4, ram: { total_mb: 8192, free_mb: 6000 } },
  } as never);
  clock += 60 * 60_000;
  svc.sweep();
  expect({ status: mdb.repos.nodes.get(node.id)?.status, lostReported: lostReports.includes('pi') }).toEqual({
    status: 'unreachable',
    lostReported: true,
  });
});
