import {
  managedLabels,
  type InventoryContainer,
  type NodeDockerResultMessage,
  type NodeInventory,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ORPHAN_GRACE_MS, OrphanTracker } from './orphans.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

function container(id: string, labels: Record<string, string>, state = 'running'): InventoryContainer {
  return {
    id,
    name: `ctr-${id}`,
    image: 'alpine',
    state,
    status: '',
    created_at: '2026-11-25T10:00:00.000Z',
    ports: [],
    labels,
    managed: labels['vibem.managed'] === 'true',
    project_id: labels['vibem.project'] ?? null,
    kind: labels['vibem.kind'] ?? null,
    run_id: labels['vibem.run'] ?? null,
  };
}

function setup() {
  let clock = Date.parse('2026-11-25T10:00:00.000Z');
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const archived = mdb.repos.projects.create({ slug: 'old', name: 'Old' });
  mdb.repos.projects.update(archived.id, { status: 'archived' });
  const newRun = () =>
    mdb.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'haiku', effort: 'low' });
  const live = newRun();
  const ended = newRun();
  mdb.repos.runs.update(ended.id, { status: 'succeeded' });
  const lbl = (kind: 'run' | 'test_stack', project_id: string, run?: string) =>
    managedLabels({ kind, createdBy: 'agent', project: project_id, run, node: 'N1' });
  const containers = [
    container('live', lbl('run', project.id, live.id)),
    container('ended', lbl('run', project.id, ended.id)),
    container('stack', lbl('test_stack', project.id, ended.id)),
    container('ghost', lbl('run', project.id, '01JZZZZZZZZZZZZZZZZZZZZZZZ')),
    container('arch', lbl('test_stack', archived.id)),
    container('exited', lbl('run', project.id, ended.id), 'exited'),
    container('foreign', {}),
    // Another node or master on the same Docker daemon, and an unlabelled container of an older version (task 232).
    container('other-node', { ...lbl('run', project.id, ended.id), 'vibem.node': 'N2' }),
    container('no-node', managedLabels({ kind: 'run', createdBy: 'system', project: project.id, run: ended.id })),
  ];
  const inventory: NodeInventory = {
    collected_at: '2026-11-25T10:00:00.000Z',
    containers,
    images: [],
    volumes: [],
    networks: [],
    truncated: false,
    error: null,
  };
  const node = { id: 'N1', name: 'pi' };
  const stops: string[] = [];
  let answer: Partial<NodeDockerResultMessage> = { ok: true };
  const nodes = {
    list: () => [node],
    inventory: () => ({ node_id: node.id, node_name: node.name, received_at: null, inventory }),
    dockerAction: async (_id: string, a: { action: string; target: string }) => {
      stops.push(`${a.action} ${a.target}`);
      return { type: 'docker.result', request_id: 'x', ok: true, ...answer } as NodeDockerResultMessage;
    },
  };
  const events = new EventBus({ repos: mdb.repos });
  const tracker = new OrphanTracker({ repos: mdb.repos, nodes: nodes as never, events, now: () => clock });
  return {
    tracker,
    stops,
    ended,
    containers,
    tick: (ms: number) => (clock += ms),
    fail: (msg: string) => (answer = { ok: false, error: { code: 'failed', message: msg } }),
    activity: () => mdb.repos.events.list({ limit: 50 }).map((e) => JSON.stringify(e)),
  };
}

describe('orphan detection (task 234)', () => {
  it('flags managed containers of ended/unknown runs and archived projects, never live or unmanaged ones', async () => {
    const t = setup();
    await t.tracker.sweep();
    const reasons = Object.fromEntries(t.containers.map((c) => [c.id, t.tracker.orphanOf('N1', c.id)?.reason ?? null]));
    expect(reasons).toEqual({
      live: null,
      ended: 'run_ended',
      stack: 'run_ended',
      ghost: 'run_unknown',
      arch: 'project_archived',
      exited: 'run_ended',
      foreign: null,
      'other-node': null,
      'no-node': null,
    });
    expect(t.tracker.orphanOf('N1', 'ended')).toMatchObject({
      since: '2026-11-25T10:00:00.000Z',
      stop_at: new Date(Date.parse('2026-11-25T10:00:00.000Z') + ORPHAN_GRACE_MS).toISOString(),
      stopped_at: null,
    });
  });

  it('stops running orphans once after the grace period; exited ones are left alone', async () => {
    const t = setup();
    await t.tracker.sweep();
    t.tick(ORPHAN_GRACE_MS - 1000);
    await t.tracker.sweep();
    expect(t.stops).toEqual([]);
    t.tick(1000);
    await t.tracker.sweep();
    expect(t.stops.sort()).toEqual([
      'container.stop arch',
      'container.stop ended',
      'container.stop ghost',
      'container.stop stack',
    ]);
    expect(t.tracker.orphanOf('N1', 'ended')?.stopped_at).toBe('2026-11-25T10:10:00.000Z');
    // The inventory still says running (no fresh report yet): no second attempt.
    t.tick(ORPHAN_GRACE_MS);
    await t.tracker.sweep();
    expect(t.stops).toHaveLength(4);
    expect(t.activity().filter((e) => e.includes('docker.orphan_stopped'))).toHaveLength(4);
  });

  it('records a failed auto-stop on the orphan', async () => {
    const t = setup();
    t.fail('docker down');
    await t.tracker.sweep();
    t.tick(ORPHAN_GRACE_MS);
    await t.tracker.sweep();
    expect(t.tracker.orphanOf('N1', 'ended')?.stop_error).toBe('docker down');
  });

  it('reports a test stack left running by a run once, and lists it for the run summary', async () => {
    const t = setup();
    await t.tracker.sweep();
    await t.tracker.sweep();
    const leftovers = t.activity().filter((e) => e.includes('run.leftover'));
    expect(leftovers).toHaveLength(1);
    expect(leftovers[0]).toContain('left test stack container ctr-stack running on pi');
    expect(t.tracker.leftovers(t.ended.id)).toEqual([
      { node_id: 'N1', node_name: 'pi', container_id: 'stack', name: 'ctr-stack', state: 'running' },
    ]);
  });
});
