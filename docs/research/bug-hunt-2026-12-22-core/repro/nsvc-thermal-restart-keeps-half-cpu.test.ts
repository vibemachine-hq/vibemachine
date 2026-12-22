// VM-2222 (core bug hunt 2026-12-22): on a hot node the master halves the CPU limit of the running runs and gives it back
// once the node has cooled down (SPEC §17.x thermal policy, `thermal_policy: throttle`, the default). The limits to give
// back live only in the monitor's memory, the halved ones in the run (`run.control`): after a master restart a node that
// has cooled down gives nothing back, and one that is still hot has its runs halved again and "restored" to the half.
import type { Node, NodeHeartbeat, Run, RunControlAction } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { NodeThermalMonitor } from '../../../../packages/master/src/nodes/thermal.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
  /** A master process: its own monitor on the same database; `control` stores the limit as RunService.control does. */
  const master = () =>
    new NodeThermalMonitor({
      repos: db.repos,
      control: (r: Run, a: RunControlAction) => {
        const was = r.control ?? { paused_at: null, max_run_minutes: null, memory_mb: null, cpus: null };
        if (a.action === 'limits') db.repos.runs.update(r.id, { control: { ...was, cpus: a.cpus ?? null } } as never);
        return Promise.resolve();
      },
    });
  const at = (temperature: number) => ({ at: '', temperature, throttling: '0x0' }) as NodeHeartbeat;
  const cpus = () => {
    const r = db.repos.runs.get(run.id) as Run;
    return r.control?.cpus ?? r.resources?.limits.cpus;
  };
  return { node: db.repos.nodes.get(node.id) as Node, master, at, cpus };
}

describe('VM-2222 thermal policy across a master restart', () => {
  it('control: without a restart the run gets its 4 CPUs back', async () => {
    const w = world();
    const m = w.master();
    await m.onHeartbeat(w.node, w.at(84));
    expect(w.cpus()).toBe(2);
    await m.onHeartbeat(w.node, w.at(70));
    expect(w.cpus()).toBe(4);
  });

  it('the run gets its 4 CPUs back when the node cooled down while the master restarted', async () => {
    const w = world();
    await w.master().onHeartbeat(w.node, w.at(84));
    const restarted = w.master();
    await restarted.onHeartbeat(w.node, w.at(70));
    await restarted.onHeartbeat(w.node, w.at(65));
    expect(w.cpus()).toBe(4);
  });

  it('a node still hot after the restart does not halve its runs again, and gives the 4 CPUs back later', async () => {
    const w = world();
    await w.master().onHeartbeat(w.node, w.at(84));
    const restarted = w.master();
    await restarted.onHeartbeat(w.node, w.at(85));
    const whileHot = w.cpus();
    await restarted.onHeartbeat(w.node, w.at(70));
    expect({ whileHot, after: w.cpus() }).toEqual({ whileHot: 2, after: 4 });
  });
});
