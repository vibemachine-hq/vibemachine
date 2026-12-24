import type { NodeDiskGcResult, NodeHeartbeat } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { EventBus } from '../events/index.js';
import { HEALTH_REOPEN_COOLDOWN_MS } from '../inbox/health.js';
import { DISK_GC_COOLDOWN_MS, NodeDiskMonitor } from './disk.js';

const dbs: ReturnType<typeof memoryDb>[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function setup(gcAfterMb = 9500) {
  const mdb = memoryDb();
  dbs.push(mdb);
  let clock = Date.parse('2026-11-25T12:00:00Z');
  const events = new EventBus({ repos: mdb.repos, now: () => clock });
  const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  // Budget 10 GB, per-run max 2 GB.
  mdb.repos.nodes.update(node.id, { resources: { allocatable: { disk_gb: 10 }, limits_per_run_max: { disk_gb: 2 } } });
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const old = mdb.repos.projects.create({ slug: 'old', name: 'Old' });
  mdb.repos.projects.update(old.id, { status: 'archived' });
  const idle = mdb.repos.projects.create({ slug: 'idle', name: 'Idle' });
  const run = mdb.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  const gcs: Parameters<ConstructorParameters<typeof NodeDiskMonitor>[0]['gc']>[1][] = [];
  const stops: [string, string, string][] = [];
  const monitor = new NodeDiskMonitor({
    repos: mdb.repos,
    events,
    transaction: mdb.transaction,
    now: () => clock,
    stopOnNode: (nodeId, runId, reason) => {
      stops.push([nodeId, runId, reason]);
      return Promise.resolve(true);
    },
    gc: (nodeId, input) => {
      gcs.push(input);
      const result: NodeDiskGcResult = {
        node_id: nodeId,
        node_name: 'pi',
        dry_run: input.dry_run,
        before_mb: 9800,
        after_mb: gcAfterMb,
        target_mb: input.target_mb,
        over_target: gcAfterMb > input.target_mb,
        items: [{ step: 'dangling_image', target: 'sha256:x', label: 'x', freed_mb: 300 }],
      };
      return Promise.resolve(result);
    },
  });
  const beat = async (hb: NodeHeartbeat) => {
    mdb.repos.nodes.recordHeartbeat(node.id, hb);
    monitor.onHeartbeat(mdb.repos.nodes.get(node.id)!, hb, 6);
    await new Promise((r) => setTimeout(r, 10));
  };
  const usage = (total_mb: number) => ({
    measured_at: '2026-11-25T12:00:00.000Z',
    images_mb: total_mb,
    caches_mb: 0,
    workspaces_mb: 0,
    total_mb,
  });
  return {
    mdb,
    node,
    run,
    shop,
    old,
    idle,
    monitor,
    gcs,
    stops,
    beat,
    usage,
    tick: (ms: number) => (clock += ms),
    events: (type: string) => mdb.repos.events.list({ type }),
  };
}

describe('node disk monitor (task 132)', () => {
  it('warns a run at 90 % of its disk quota once and stops it at 100 % with reason disk_quota', async () => {
    const t = setup();
    await t.beat({ run_disk_mb: { [t.run.id]: 1900 } });
    await t.beat({ run_disk_mb: { [t.run.id]: 1950 } });
    expect(t.events('run.disk_warning')).toHaveLength(1);
    expect(t.mdb.repos.runs.get(t.run.id)?.status).toBe('running');
    expect(t.stops).toEqual([]);
    await t.beat({ run_disk_mb: { [t.run.id]: 2048 } });
    expect(t.mdb.repos.runs.get(t.run.id)).toMatchObject({ status: 'stopped', reason: 'disk_quota' });
    // The node stops the session right away (task 256), not after the orphan grace.
    expect(t.stops).toEqual([[t.node.id, t.run.id, 'disk_quota']]);
    expect(t.events('run.ended')[0]?.data).toMatchObject({ reason: 'disk_quota', limit_mb: 2048 });
    const [item] = t.mdb.repos.inbox.list({ type: 'health' });
    expect(item).toMatchObject({ run_id: t.run.id, project_id: t.shop.id, dedup_key: `disk-quota:${t.run.id}` });
    expect(item?.title).toMatch(/disk quota exceeded \(2048 of 2048 MB\)/);
    // A stopped run is not stopped again.
    await t.beat({ run_disk_mb: { [t.run.id]: 3000 } });
    expect(t.events('run.ended')).toHaveLength(1);
  });

  it('GCs a node above 90 % down to 80 %, with project states and active runs, at most every 10 min', async () => {
    const t = setup(7000);
    await t.beat({ disk_usage: t.usage(9000) }); // 87.9 %: nothing
    expect(t.gcs).toHaveLength(0);
    await t.beat({ disk_usage: t.usage(9300) });
    expect(t.gcs).toHaveLength(1);
    expect(t.gcs[0]).toMatchObject({ target_mb: 8192, dry_run: false, active_runs: [t.run.id] });
    const states = Object.fromEntries(t.gcs[0]!.projects.map((p) => [p.slug, p.state]));
    expect(states).toEqual({ shop: 'active', old: 'archived', idle: 'inactive' });
    expect(t.events('node.disk_gc')).toHaveLength(1);
    // The GC got below 90 %: no inbox item; the cooldown holds back the next one.
    expect(t.mdb.repos.inbox.list({ type: 'health' })).toHaveLength(0);
    await t.beat({ disk_usage: t.usage(9300) });
    expect(t.gcs).toHaveLength(1);
    t.tick(DISK_GC_COOLDOWN_MS);
    await t.beat({ disk_usage: t.usage(9300) });
    expect(t.gcs).toHaveLength(2);
  });

  it.each([
    ['of a paused project', 'paused', 0],
    ['of an archived project', 'archived', 0],
    ['started 8 days ago (a controller)', 'active', 8],
  ] as const)('a project with a live run counts as active: a run %s (VM-2421)', (_name, status, days) => {
    const t = setup();
    t.mdb.repos.projects.update(t.shop.id, { status });
    t.tick(Date.parse(t.run.created_at) + days * 86_400_000 - Date.parse('2026-11-25T12:00:00Z'));
    const state = () => t.monitor.gcInput(t.node.id, 0, false).projects.find((p) => p.id === t.shop.id)!.state;
    expect(state()).toBe('active');
    const ended_at = new Date(Date.parse(t.run.created_at) + days * 86_400_000).toISOString();
    t.mdb.repos.runs.update(t.run.id, { status: 'succeeded', ended_at });
    // The end of a long run is activity too; a project that is not active needs a live run.
    expect(state()).toBe(status === 'active' ? 'active' : status === 'paused' ? 'inactive' : 'archived');
    t.tick(8 * 86_400_000);
    expect(state()).toBe(status === 'archived' ? 'archived' : 'inactive');
  });

  it('raises one health item per episode when the GC cannot get below 90 %, resolved below it (VM-166)', async () => {
    const t = setup(9500);
    await t.beat({ disk_usage: t.usage(9800) });
    expect(t.mdb.repos.nodes.get(t.node.id)?.effective_resources.disk).toMatchObject({
      pressure: true,
      accepting_runs: false,
    });
    const items = () => t.mdb.repos.inbox.list({ type: 'health' });
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({
      title: 'Node pi: disk budget full after GC (9500 of 10240 MB)',
      dedup_key: `disk-full:${t.node.id}`,
      node_id: t.node.id,
      created_by: 'system',
    });
    t.tick(DISK_GC_COOLDOWN_MS);
    await t.beat({ disk_usage: t.usage(9800) });
    expect(items()).toHaveLength(1);
    // Back below 90 % ends the episode; back again reopens the same item (VM-1619; after the cool-down too, VM-1760).
    await t.beat({ disk_usage: t.usage(5000) });
    expect(items()[0]).toMatchObject({ status: 'resolved' });
    expect(items()[0]?.context).toMatch(/Recovered after .*: pi is below its disk threshold again\./);
    t.tick(DISK_GC_COOLDOWN_MS);
    await t.beat({ disk_usage: t.usage(9800) });
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ status: 'open', title: expect.stringMatching(/\(2×\)$/) });
    await t.beat({ disk_usage: t.usage(5000) });
    t.tick(HEALTH_REOPEN_COOLDOWN_MS);
    await t.beat({ disk_usage: t.usage(9800) });
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ status: 'open', title: expect.stringMatching(/\(3×\)$/) });
  });
});

describe('GC target of the node settings (task VM-134)', () => {
  it('the target share of the budget, lower by what images/caches hold above their budgets', async () => {
    const { effectiveNodeResources } = await import('@vibem/shared');
    const { gcTargetMb } = await import('./disk.js');
    const hb = {
      disk: { total_mb: 100_000, free_mb: 50_000 },
      disk_usage: { measured_at: '', images_mb: 6144, caches_mb: 1024, workspaces_mb: 0, total_mb: 8000 },
    };
    const node = (settings: Record<string, unknown>) => ({
      settings,
      last_heartbeat: hb,
      effective_resources: effectiveNodeResources({ allocatable: { disk_gb: 10 } }, hb, settings),
    });
    expect(gcTargetMb(node({}))).toBe(8192);
    expect(gcTargetMb(node({ 'disk.gc_target_pct': 50 }))).toBe(5120);
    // Images 6144 MB over 80 % of a 5 GB budget (4096 MB) → 2048 MB more to free: 8000 − 2048.
    expect(gcTargetMb(node({ 'disk.images_budget_gb': 5 }))).toBe(5952);
  });
});
