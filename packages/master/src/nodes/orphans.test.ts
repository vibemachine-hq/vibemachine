import {
  managedLabels,
  type InventoryContainer,
  type InventoryImage,
  type NodeDockerResultMessage,
  type NodeInventory,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { ORPHAN_GRACE_MS, OrphanTracker, RUN_IMAGE_RETRY_MS } from './orphans.js';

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

function image(id: string, labels: Record<string, string>, containers = 0): InventoryImage {
  return {
    id,
    tags: [`img:${id}`],
    size_bytes: 1,
    created_at: '2026-11-25T10:00:00.000Z',
    containers,
    labels,
    managed: labels['vibem.managed'] === 'true',
    project_id: labels['vibem.project'] ?? null,
    kind: labels['vibem.kind'] ?? null,
  };
}

function setup(settings: Record<string, unknown> = {}) {
  let clock = Date.parse('2026-11-25T10:00:00.000Z');
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const archived = mdb.repos.projects.create({ slug: 'old', name: 'Old' });
  mdb.repos.projects.update(archived.id, { status: 'archived' });
  const newRun = () =>
    mdb.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'haiku', effort: 'low' });
  const live = newRun();
  const ended = newRun();
  mdb.repos.runs.update(ended.id, { status: 'succeeded', ended_at: '2026-11-25T10:00:00.000Z' });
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
    images: [
      // VM-884: images runs built through their Docker proxy (kept ones and leftovers of a crashed node).
      image('kept', { ...lbl('test_stack', project.id, ended.id), 'vibem.keep': 'true' }),
      image('used', lbl('test_stack', project.id, ended.id), 1),
      image('live-img', lbl('test_stack', project.id, live.id)),
      image('built', managedLabels({ kind: 'image_build', createdBy: 'system', project: project.id, node: 'N1' })),
      image('other-node-img', { ...lbl('test_stack', project.id, ended.id), 'vibem.node': 'N2' }),
      image('pulled', {}),
    ],
    volumes: [],
    networks: [],
    truncated: false,
    error: null,
  };
  const node = { id: 'N1', name: 'pi', settings };
  const stops: string[] = [];
  let answer: Partial<NodeDockerResultMessage> = { ok: true };
  const nodes = {
    list: () => [node],
    inventory: () => ({ node_id: node.id, node_name: node.name, received_at: null, inventory }),
    dockerAction: async (_id: string, a: { action: string; target: string; force?: boolean }) => {
      stops.push(`${a.action} ${a.target}${a.force ? ' (force)' : ''}`);
      return { type: 'docker.result', request_id: 'x', ok: true, ...answer } as NodeDockerResultMessage;
    },
  };
  const events = new EventBus({ repos: mdb.repos });
  const tracker = new OrphanTracker({ repos: mdb.repos, nodes: nodes as never, events, now: () => clock });
  return {
    tracker,
    stops,
    ended,
    live,
    project,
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

  it("keeps a run's clone and commit containers labelled with the real run id past the grace (VM-1568)", async () => {
    const t = setup();
    const helper = (id: string, kind: 'run' | 'job', run: string, step: string) =>
      container(id, {
        ...managedLabels({ kind, createdBy: 'system', project: t.project.id, run, node: 'N1' }),
        'vibem.step': step,
      });
    // What the node labels now (the real run id) and what it labelled before the fix (the runtime id).
    t.containers.push(
      helper('clone', 'run', t.live.id, 'clone'),
      helper('commit', 'job', t.live.id, 'commit'),
      helper('derived-clone', 'run', `${t.live.id}-clone`, 'clone'),
    );
    expect(
      t.tracker.reason(
        t.containers.find((c) => c.id === 'clone')!,
        'N1',
      ),
    ).toBeNull();
    expect(
      t.tracker.reason(
        t.containers.find((c) => c.id === 'commit')!,
        'N1',
      ),
    ).toBeNull();
    expect(
      t.tracker.reason(
        t.containers.find((c) => c.id === 'derived-clone')!,
        'N1',
      ),
    ).toBe('run_unknown');
    // A clone still running after the grace period survives the sweeps; only the derived label was stopped.
    await t.tracker.sweep();
    t.tick(ORPHAN_GRACE_MS + 60_000);
    await t.tracker.sweep();
    expect(t.stops).not.toContain('container.stop clone');
    expect(t.stops).not.toContain('container.stop commit');
    expect(t.stops).toContain('container.stop derived-clone');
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

  describe('kept run images (VM-884)', () => {
    const HOUR = 3_600_000;
    const removed = (t: ReturnType<typeof setup>) => t.stops.filter((x) => x.startsWith('image.rm'));

    it('removes unused images of ended runs once the run ended runtime.run_image_ttl_hours ago', async () => {
      const t = setup();
      t.tick(72 * HOUR - 60_000);
      await t.tracker.sweep();
      expect(removed(t)).toEqual([]);
      t.tick(60_000);
      await t.tracker.sweep();
      // Not one in use, of a live run, not built by a run, of another node or unmanaged.
      expect(removed(t)).toEqual(['image.rm kept (force)']);
      const audit = t.activity().filter((e) => e.includes('"docker.action"'));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toContain('run_image_ttl');
      // The inventory still lists it (no fresh report yet): sent once, retried only after an hour.
      await t.tracker.sweep();
      expect(removed(t)).toHaveLength(1);
      t.tick(RUN_IMAGE_RETRY_MS);
      await t.tracker.sweep();
      expect(removed(t)).toHaveLength(2);
    });

    it('follows the node setting', async () => {
      const t = setup({ 'runtime.run_image_ttl_hours': 1 });
      t.tick(HOUR);
      await t.tracker.sweep();
      expect(removed(t)).toEqual(['image.rm kept (force)']);
    });
  });
});

describe('node script containers (VM-1798, bug hunt VM-1721)', () => {
  it('a running pipeline script container is not stopped as an orphan; in an archived project it still is', async () => {
    let clock = Date.parse('2026-11-25T10:00:00.000Z');
    const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const archived = mdb.repos.projects.create({ slug: 'old', name: 'Old' });
    mdb.repos.projects.update(archived.id, { status: 'archived' });
    const scriptId = '01JZSCR1PT0000000000000000';
    // The labels as the node's runScript sets them, plus the run label the Docker runtime adds (runLabel = spec.runId).
    const script = (projectId: string) => ({
      ...managedLabels({ kind: 'job', createdBy: 'automation', project: projectId, job: scriptId, node: 'N1' }),
      'vibem.run': scriptId,
    });
    const inventory = {
      collected_at: '2026-11-25T10:00:00.000Z',
      containers: [container('step', script(project.id)), container('old-step', script(archived.id))],
      images: [],
    } as unknown as NodeInventory;
    const stops: string[] = [];
    const tracker = new OrphanTracker({
      repos: mdb.repos,
      nodes: {
        list: () => [{ id: 'N1', name: 'n1', settings: {} }],
        inventory: () => ({ inventory }),
        dockerAction: async (_node: string, input: { target: string }) => {
          stops.push(input.target);
          return { ok: true };
        },
      } as never,
      now: () => clock,
    });
    await tracker.sweep();
    clock += ORPHAN_GRACE_MS + 1_000;
    await tracker.sweep();
    expect(tracker.orphanOf('N1', 'step')).toBeNull();
    expect(tracker.orphanOf('N1', 'old-step')?.reason).toBe('project_archived');
    expect(stops).toEqual(['old-step']);
  });
});

describe('shared session containers (VM-2337)', () => {
  it('are left behind only without a live controller session of the project in a container of the node', () => {
    const t = setup();
    const node = mdb.repos.nodes.create({ name: 'n1', arch: 'arm64' });
    const other = mdb.repos.nodes.create({ name: 'n2', arch: 'arm64' });
    // As the node labels it; older nodes report the run label as `run_id` too.
    const shared = container('shared', {
      ...managedLabels({ kind: 'run', createdBy: 'system', project: t.project.id, node: node.id }),
      'vibem.run': `shared-controller-${t.project.id.toLowerCase()}`,
      'vibem.share': `controller-${t.project.id.toLowerCase()}`,
    });
    const reason = () => t.tracker.reason(shared, node.id);
    const session = (over: object = {}) =>
      mdb.repos.runs.create({
        project_id: t.project.id,
        mode: 'controller',
        provider: 'claude',
        model: 'haiku',
        effort: 'low',
        status: 'running',
        node_id: node.id,
        ...over,
      });
    expect(reason()).toBe('run_ended');
    // None of these is in the container.
    session({ node_id: other.id });
    session({ runtime: 'host' });
    session({ mode: 'dev' });
    session({ status: 'idle' });
    expect(reason()).toBe('run_ended');
    const first = session();
    const second = session({ status: 'starting' });
    expect(reason()).toBeNull();
    mdb.repos.runs.update(first.id, { status: 'succeeded' });
    expect(reason()).toBeNull();
    mdb.repos.runs.update(second.id, { status: 'stopped' });
    expect(reason()).toBe('run_ended');
  });
});
