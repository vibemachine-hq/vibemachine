import type { GpuEnforceVram, NodeHeartbeat } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { EventBus } from '../events/index.js';
import { RunLogService } from '../runs/run-log.js';
import { NodeVramMonitor, vramQuotaKey, vramWarnKey } from './vram.js';

const dbs: ReturnType<typeof memoryDb>[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function setup(enforce: GpuEnforceVram = 'warn') {
  const mdb = memoryDb();
  dbs.push(mdb);
  const clock = Date.parse('2026-12-02T12:00:00Z');
  const events = new EventBus({ repos: mdb.repos, now: () => clock });
  const node = mdb.repos.nodes.create({ name: 'x86', arch: 'amd64' });
  const other = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const resources = (vram_mb?: number) => ({
    limits: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
    requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: 20 },
    gpu: { count: 1, vendor: 'nvidia' as const, ...(vram_mb ? { vram_mb } : {}) },
  });
  const mkRun = (vram_mb?: number, nodeId = node.id) =>
    mdb.repos.runs.create({
      project_id: shop.id,
      mode: 'dev',
      node_id: nodeId,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      resources: resources(vram_mb),
    } as never);
  const stops: [string, string, string][] = [];
  const published: string[] = [];
  events.subscribe((e) => void published.push(e.type));
  const runLog = new RunLogService({ repos: mdb.repos, events, now: () => clock });
  let mode = enforce;
  const monitor = new NodeVramMonitor({
    repos: mdb.repos,
    events,
    transaction: mdb.transaction,
    now: () => clock,
    runLog,
    enforce: () => mode,
    stopOnNode: (nodeId, runId, reason) => {
      stops.push([nodeId, runId, reason]);
      return Promise.resolve(true);
    },
  });
  const beat = (hb: NodeHeartbeat, n = node) => monitor.onHeartbeat(n, hb);
  const health = () => mdb.repos.inbox.list({ type: 'health' });
  return {
    mdb,
    node,
    other,
    mkRun,
    stops,
    published,
    runLog,
    beat,
    health,
    setMode: (m: GpuEnforceVram) => (mode = m),
  };
}

describe('NodeVramMonitor (task VM-191)', () => {
  it('warn: a run above its vram_mb gets one log line, event and inbox item, and keeps running', () => {
    const t = setup('warn');
    const run = t.mkRun(4096);
    t.beat({ run_vram_mb: { [run.id]: 3000 } });
    expect(t.health()).toHaveLength(0);
    t.beat({ run_vram_mb: { [run.id]: 5000.4 } });
    t.beat({ run_vram_mb: { [run.id]: 6000 } });
    expect(t.mdb.repos.runs.get(run.id)?.status).toBe('running');
    expect(t.stops).toEqual([]);
    const items = t.health();
    expect(items).toHaveLength(1);
    expect(items[0]!.dedup_key).toBe(vramWarnKey(run.id));
    expect(items[0]!.title).toContain('5000 of 4096 MB on x86');
    expect(t.mdb.repos.events.list({ type: 'run.vram_warning' })).toHaveLength(1);
    const log = t.runLog.list(run.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ step: 'session', state: 'info' });
    expect(log[0]!.detail).toContain('5000 of 4096 MB VRAM');
  });

  it('stop: the run is stopped with reason vram_quota, the node told, the owner told', () => {
    const t = setup('stop');
    const run = t.mkRun(2048);
    t.beat({ run_vram_mb: { [run.id]: 2049 } });
    const stopped = t.mdb.repos.runs.get(run.id)!;
    expect(stopped.status).toBe('stopped');
    expect(stopped.reason).toBe('vram_quota');
    expect(stopped.ended_at).toBe('2026-12-02T12:00:00.000Z');
    expect(t.stops).toEqual([[t.node.id, run.id, 'vram_quota']]);
    expect(t.published).toContain('run.ended');
    expect(t.health().map((i) => i.dedup_key)).toEqual([vramQuotaKey(run.id)]);
    expect(t.runLog.list(run.id).at(-1)).toMatchObject({ step: 'end', state: 'failed' });
    // An ended run is not checked again.
    t.beat({ run_vram_mb: { [run.id]: 9999 } });
    expect(t.stops).toHaveLength(1);
  });

  it('reads the setting per heartbeat (a warned run is stopped once the owner switches to stop)', () => {
    const t = setup('warn');
    const run = t.mkRun(1000);
    t.beat({ run_vram_mb: { [run.id]: 1500 } });
    expect(t.mdb.repos.runs.get(run.id)?.status).toBe('running');
    t.setMode('stop');
    t.beat({ run_vram_mb: { [run.id]: 1500 } });
    expect(t.mdb.repos.runs.get(run.id)?.reason).toBe('vram_quota');
  });

  it('ignores runs without vram_mb, at the limit, of another node, unknown or ended', () => {
    const t = setup('stop');
    const noLimit = t.mkRun();
    const atLimit = t.mkRun(1024);
    const elsewhere = t.mkRun(100, t.other.id);
    const ended = t.mkRun(100);
    t.mdb.repos.runs.update(ended.id, { status: 'succeeded' });
    t.beat({
      run_vram_mb: {
        [noLimit.id]: 50_000,
        [atLimit.id]: 1024,
        [elsewhere.id]: 500,
        [ended.id]: 500,
        '01M8ZZZZZZZZZZZZZZZZZZZZZZ': 500,
      },
    });
    t.beat({});
    expect(t.stops).toEqual([]);
    expect(t.health()).toEqual([]);
    for (const r of [noLimit, atLimit, elsewhere]) expect(t.mdb.repos.runs.get(r.id)?.status).toBe('running');
  });
});
