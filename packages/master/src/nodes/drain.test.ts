// Drain (task VM-5): a draining node takes no new runs and empties; when its active runs ended it is cordoned with
// `cordon_reason: drain` until uncordoned. Offline nodes hold the drain and come back cordoned.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { nodeProblems } from './problems.js';
import { NodeService } from './service.js';

let mdb: MasterDatabase;
let svc: NodeService;
let clock: number;
const T0 = Date.parse('2026-12-03T12:00:00.000Z');
const statusEvents = () =>
  mdb.repos.events
    .list({ types: ['node.status'], limit: 50 })
    .reverse()
    .map((e) => [e.actor, e.summary]);
const beat = (id: string) =>
  (svc as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(id, {
    at: new Date(clock).toISOString(),
    cpu: 5,
    load: [0.1, 0.1, 0.1],
    ram: { total_mb: 8000, free_mb: 6000 },
    disk: { total_mb: 100_000, free_mb: 60_000 },
  });

beforeEach(() => {
  clock = T0;
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos, now: () => clock }),
    helloTimeoutMs: 60_000,
    now: () => clock,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

function online(name: string) {
  const node = mdb.repos.nodes.create({ name, arch: 'arm64' });
  mdb.repos.nodes.update(node.id, { status: 'ready' });
  beat(node.id);
  return node;
}

function run(nodeId: string, status: Run['status']): Run {
  const project = mdb.repos.projects.getBySlug('alpha') ?? mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    node_id: nodeId,
  } as never) as Run;
  return mdb.repos.runs.update(r.id, { status } as never) as Run;
}

describe('drain (task VM-5)', () => {
  it('a node with active runs drains until they ended, then is cordoned (drain) until uncordoned', () => {
    const node = online('pi');
    const a = run(node.id, 'running');
    const b = run(node.id, 'queued');
    run(node.id, 'succeeded');
    run(node.id, 'idle');
    expect(svc.activeRuns(node.id)).toBe(2);
    expect(svc.drain('pi', 'owner')).toMatchObject({ status: 'draining', cordon_reason: null });
    // Draining again changes nothing.
    expect(svc.drain('pi', 'owner').status).toBe('draining');
    // One run ended: still draining.
    mdb.repos.runs.update(a.id, { status: 'succeeded' } as never);
    expect(svc.finishDrains()).toEqual([]);
    // The sweep (every 10 s) finishes the drain once the last one ended.
    mdb.repos.runs.update(b.id, { status: 'stopped' } as never);
    clock += 10_000;
    beat(node.id);
    svc.sweep();
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
    // A drained node stays drained: draining again or a heartbeat changes nothing.
    expect(svc.drain('pi').status).toBe('cordoned');
    beat(node.id);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('cordoned');
    expect(svc.uncordon('pi', 'owner')).toMatchObject({ status: 'ready', cordon_reason: null });
    expect(statusEvents()).toEqual([
      ['owner', 'node pi draining by owner: waiting for 2 active run(s) to end'],
      ['system', 'node pi drained: its runs ended'],
      ['owner', 'node pi uncordoned by owner (was cordoned: drain)'],
    ]);
  });

  it('a node without active runs is drained at once; a cordoned one too (the drain replaces the cordon)', () => {
    online('idle');
    expect(svc.drain('idle', 'controller:global')).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
    const cordoned = online('busy');
    run(cordoned.id, 'running');
    svc.cordon('busy');
    expect(svc.drain('busy')).toMatchObject({ status: 'draining', cordon_reason: null });
    expect(statusEvents()[0]).toEqual(['controller:global', 'node idle drained by controller:global (no active runs)']);
  });

  it('uncordon ends a drain in progress', () => {
    const node = online('pi');
    run(node.id, 'running');
    svc.drain('pi');
    expect(svc.uncordon('pi')).toMatchObject({ status: 'ready' });
    expect(svc.finishDrains()).toEqual([]);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
  });

  it('a draining node that goes offline comes back cordoned (drain); an offline node holds a drain', () => {
    const node = online('deck');
    run(node.id, 'running');
    svc.drain('deck');
    clock += 5 * 60_000;
    expect(svc.sweep().map((n) => [n.status, n.cordon_reason])).toEqual([['unreachable', 'drain']]);
    beat(node.id);
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });

    const off = mdb.repos.nodes.create({ name: 'off', arch: 'arm64', status: 'unreachable' });
    expect(svc.drain('off')).toMatchObject({ status: 'unreachable', cordon_reason: 'drain' });
    beat(off.id);
    expect(mdb.repos.nodes.get(off.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
    expect(() => svc.drain('nope')).toThrow(/not found/);
  });

  it('problems say what a drain means', () => {
    const node = online('pi');
    run(node.id, 'running');
    const now = { now: clock };
    const draining = svc.drain('pi');
    expect(nodeProblems(draining, now).map((p) => [p.code, p.message])).toEqual([
      ['draining', 'It takes no new runs; it is cordoned once its active runs have ended.'],
    ]);
  });
});
