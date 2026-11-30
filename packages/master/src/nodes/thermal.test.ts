// Thermal policy (task VM-3): a simulated temperature on the heartbeat lowers the CPU of the node's running runs,
// once per episode, and restores it after the node cooled down by the hysteresis.
import type { Node, NodeHeartbeat, Run, RunControlAction } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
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
      runs: { list: (f: { node_id?: string; status?: string }) => list.filter((r) => r.status === f.status) },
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
