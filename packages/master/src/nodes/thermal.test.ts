// Thermal policy (task VM-3): a simulated temperature on the heartbeat lowers the CPU of the node's running runs,
// once per episode, and restores it after the node cooled down by the hysteresis.
import type { Node, NodeHeartbeat, Run, RunControlAction } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeThermalMonitor, thermalCpus, thermalState } from './thermal.js';

const NODE = { id: 'N1', name: 'pi', capacity: { max_temp_c: 80 } } as unknown as Node;
const hb = (temperature: number, throttling = '0x0') => ({ at: '', temperature, throttling }) as NodeHeartbeat;

function setup(runs: Partial<Run>[]) {
  const list = runs.map(
    (r, i) =>
      ({
        id: `R${i + 1}`,
        node_id: 'N1',
        status: 'running',
        runtime: 'docker',
        control: null,
        resources: { limits: { cpus: 4, memory_mb: 4096, pids: 1024, disk_gb: 20 } },
        ...r,
      }) as Run,
  );
  const calls: string[] = [];
  const events: { type: string; summary?: string; data?: unknown }[] = [];
  const monitor = new NodeThermalMonitor({
    repos: {
      runs: {
        list: (f: { node_id?: string; status?: string }) => list.filter((r) => r.status === f.status),
        thermalLimits: () => new Map(),
        setThermalLimit: () => undefined,
      },
    } as never,
    events: { publish: (e: never) => void events.push(e) } as never,
    control: async (run: Run, a: RunControlAction, actor: string) => {
      calls.push(`${run.id} ${a.action === 'limits' ? a.cpus : '?'} ${actor}`);
      if (a.action === 'limits')
        run.control = { paused_at: null, max_run_minutes: null, memory_mb: null, cpus: a.cpus ?? null };
    },
  });
  return { list, calls, events, monitor };
}

describe('thermal policy (task VM-3)', () => {
  it('thermalState: hot at max_temp_c or throttled; cool only 5 °C below; no telemetry keeps the state', () => {
    expect(thermalState(NODE, hb(80), false)).toBe('hot');
    expect(thermalState(NODE, hb(60, '0x4'), false)).toBe('hot');
    expect(thermalState(NODE, hb(79), false)).toBe('same');
    expect(thermalState(NODE, hb(78), true)).toBe('same');
    expect(thermalState(NODE, hb(75), true)).toBe('cool');
    expect(thermalCpus(4)).toBe(2);
    expect(thermalCpus(3)).toBe(1.5);
    expect(thermalCpus(0.8)).toBe(0.5);
  });

  it('a simulated hot heartbeat halves the CPU of running docker runs; cooling restores it', async () => {
    const t = setup([
      {},
      { control: { paused_at: null, max_run_minutes: null, memory_mb: null, cpus: 3 } },
      { runtime: 'host' },
    ]);
    await t.monitor.onHeartbeat(NODE, hb(70));
    expect(t.calls).toEqual([]);
    await t.monitor.onHeartbeat(NODE, hb(84));
    expect(t.monitor.isHot('N1')).toBe(true);
    // The owner's live limit (3) is what gets halved; host runs have no live limits.
    expect(t.calls).toEqual(['R1 2 thermal', 'R2 1.5 thermal']);
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({ type: 'node.thermal', data: { state: 'hot', temperature: 84 } });
    expect(t.events[0]!.summary).toMatch(/^node pi is hot \(84 °C ≥ 80 °C\): no new runs; CPU lowered for R1 4→2 CPUs/);
    // Still hot, or inside the hysteresis band: nothing new.
    await t.monitor.onHeartbeat(NODE, hb(86));
    await t.monitor.onHeartbeat(NODE, hb(77));
    expect(t.calls).toHaveLength(2);
    expect(t.events).toHaveLength(1);
    // A run that starts while hot is throttled too.
    t.list.push({ ...t.list[0]!, id: 'R4', control: null } as Run);
    await t.monitor.onHeartbeat(NODE, hb(81));
    expect(t.calls.at(-1)).toBe('R4 2 thermal');
    // The owner changed R2 meanwhile: it keeps the owner's value.
    t.list[1]!.control = { ...t.list[1]!.control!, cpus: 1 };
    // R1 ended.
    t.list[0]!.status = 'succeeded';
    await t.monitor.onHeartbeat(NODE, hb(74));
    expect(t.monitor.isHot('N1')).toBe(false);
    expect(t.calls.slice(3)).toEqual(['R4 4 thermal']);
    expect(t.events.at(-1)).toMatchObject({ data: { state: 'cool' } });
    expect(t.events.at(-1)!.summary).toBe('node pi cooled down (74 °C); CPU restored for R4 4 CPUs');
  });
});

describe('thermal policy setting (task VM-134)', () => {
  it('only throttle lowers CPU; refuse and off end an episode and never start one', () => {
    expect(thermalState(NODE, hb(85), false)).toBe('hot');
    const refuse = { ...NODE, settings: { thermal_policy: 'refuse' } } as Node;
    expect(thermalState(refuse, hb(85), false)).toBe('same');
    expect(thermalState(refuse, hb(85), true)).toBe('cool');
    const off = { ...NODE, settings: { thermal_policy: 'off' } } as Node;
    expect(thermalState(off, hb(95, '0x4'), false)).toBe('same');
  });
});

describe('thermal policy across a master restart (VM-2388)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  function world() {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' } as never);
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', capacity: { max_temp_c: 80 } } as never) as Node;
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
      resources: { limits: { cpus: 4, memory_mb: 4096, pids: 1024, disk_gb: 20 } },
    } as never) as Run;
    const calls: number[] = [];
    const errors: unknown[] = [];
    const link = { down: false };
    const setCpus = (cpus: number) =>
      db.repos.runs.update(run.id, {
        control: { paused_at: null, max_run_minutes: null, memory_mb: null, cpus },
      } as never);
    /** A master process: its own monitor on the same database; `control` stores the limit as RunService.control does. */
    const master = () => {
      const monitor = new NodeThermalMonitor({
        repos: db.repos,
        control: async (_run, a) => {
          if (link.down) throw new Error('node offline');
          if (a.action !== 'limits') return;
          calls.push(a.cpus!);
          setCpus(a.cpus!);
        },
        onError: (err) => errors.push(err),
      });
      return (temperature: number) => monitor.onHeartbeat(node, hb(temperature));
    };
    const cpus = () => (db.repos.runs.get(run.id) as Run).control?.cpus ?? 4;
    return { run, node, master, cpus, setCpus, calls, errors, link };
  }

  it('gives the limit back when the node cooled down while the master restarted', async () => {
    const w = world();
    await w.master()(84);
    expect(w.cpus()).toBe(2);
    expect(db.repos.runs.get(w.run.id)).not.toHaveProperty('thermal_cpus');
    const beat = w.master();
    await beat(70);
    await beat(65);
    expect(w.calls).toEqual([2, 4]);
    expect(db.repos.runs.thermalLimits(w.node.id).size).toBe(0);
  });

  it('does not halve again on a node still hot after the restart, and gives the full limit back later', async () => {
    const w = world();
    await w.master()(84);
    const beat = w.master();
    await beat(85);
    await beat(78);
    expect(w.cpus()).toBe(2);
    await beat(70);
    expect(w.calls).toEqual([2, 4]);
  });

  it("keeps the owner's change made during the episode", async () => {
    const w = world();
    await w.master()(84);
    w.setCpus(1);
    const beat = w.master();
    await beat(85);
    await beat(70);
    expect(w.calls).toEqual([2]);
    expect(w.cpus()).toBe(1);
    expect(db.repos.runs.thermalLimits(w.node.id).size).toBe(0);
  });

  it('a limit that could not be given back is not halved in the next episode, and is given back after it', async () => {
    const w = world();
    const beat = w.master();
    await beat(84);
    w.link.down = true;
    await beat(70);
    expect(w.errors).toHaveLength(1);
    w.link.down = false;
    await beat(84);
    expect(w.cpus()).toBe(2);
    await beat(70);
    expect(w.calls).toEqual([2, 4]);
  });

  it('a lowering that never reached the run is tried again by the next master', async () => {
    const w = world();
    db.repos.runs.setThermalLimit(w.run.id, 4);
    const beat = w.master();
    await beat(84);
    await beat(70);
    expect(w.calls).toEqual([2, 4]);
  });
});
