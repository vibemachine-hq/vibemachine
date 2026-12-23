// VM-2222: root commands meant for one node run on another machine that merely has the same host name. A joined node
// has no probe any more (task 511), so a connected probe with the node's host name is most likely a new machine that is
// being added (two Raspberry Pis are both called "raspberrypi"). `probeOfNode` takes it, even when its architecture
// differs and it is being provisioned as another node. Expected (SPEC §17.37): inspect, fix and update plans go
// "through the machine's connected probe"; without one 409 `no_probe` (or the read-only way through the node).
import type { Node, Probe, ProbeCommand, ProbeExecResult } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { DiagnosticsService } from '../../../../packages/master/src/doctor/diagnostics.js';
import { NodeUpdatePlans } from '../../../../packages/master/src/nodes/update-plan.js';

/** The old node: an amd64 machine that joined as `raspberrypi`; its own probe went away with the join. */
const NODE = {
  id: '01JNODE0000000000000000000',
  name: 'raspberrypi',
  status: 'ready',
  arch: 'amd64',
  last_heartbeat: { at: '2026-12-22T10:00:00.000Z', system: { hostname: 'raspberrypi', os: { arch: 'x64' } } },
} as unknown as Node;

/** The new machine, added as "living room": arm64, the same default host name. */
const probe = (over: Partial<Probe> = {}) =>
  ({
    id: '01JPROBE000000000000000000',
    name: 'living room',
    hostname: 'raspberrypi',
    arch: 'arm64',
    os: 'linux',
    status: 'connected',
    inventory: { hostname: 'raspberrypi' },
    sessions: ['provision-of-living-room'],
    ...over,
  }) as unknown as Probe;

function world(p: Probe) {
  const ran: string[] = [];
  const removed: string[] = [];
  let status = 'ready';
  const probes = {
    list: () => [p],
    openSession: () => undefined,
    closeSession: () => undefined,
    exec: (id: string, _s: string, c: ProbeCommand): Promise<ProbeExecResult> => {
      ran.push(`${id === p.id ? p.name : id}: ${(c as { script: string }).script.slice(0, 40)}`);
      return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' } as ProbeExecResult);
    },
    remove: (id: string) => !!removed.push(id),
  };
  const diag = new DiagnosticsService({
    doctor: { state: () => ({ report: null }), run: () => Promise.reject(new Error('unused')) } as never,
    nodes: { list: () => [NODE] },
    probes,
  });
  const plans = new NodeUpdatePlans({
    probes,
    nodes: {
      get: (id) => (id === NODE.id ? ({ ...NODE, status } as Node) : undefined),
      getByName: (n) => (n === NODE.name ? ({ ...NODE, status } as Node) : undefined),
      setState: (_id, patch) => {
        status = patch.status ?? status;
        return NODE;
      },
    },
    activeRuns: () => [],
  });
  const steps = [{ title: 'upgrade', command: { script: 'apt-get -y dist-upgrade' } }];
  const outcome = (r: Promise<unknown>) => r.then(() => 'ran', (e: { details?: { reason?: string } }) => e.details?.reason);
  return {
    ran,
    removed,
    fix: () =>
      outcome(diag.fix({ node: NODE.name, reason: 'r', steps, rerun_doctor: false } as never, 'controller:global')),
    update: () =>
      outcome(plans.apply(NODE.name, { reason: 'r', downtime: 'none', steps } as never, 'controller:global')),
  };
}

describe("VM-2222 a connected probe of another machine with the node's host name", () => {
  it('an approved fix for the node does not run there', async () => {
    const w = world(probe());
    expect({ answer: await w.fix(), ran: w.ran }).toEqual({ answer: 'no_probe', ran: [] });
  });

  it('an approved update plan for the node neither runs there nor removes that probe', async () => {
    const w = world(probe());
    const answer = await w.update();
    expect({ answer, ran: w.ran, removed: w.removed }).toEqual({ answer: 'no_probe', ran: [], removed: [] });
  });

  it("control: a probe added under the node's own name is used", async () => {
    const w = world(probe({ name: 'raspberrypi', arch: 'amd64', sessions: [] }));
    expect({ answer: await w.fix(), ran: w.ran }).toEqual({ answer: 'ran', ran: ['raspberrypi: apt-get -y dist-upgrade'] });
  });

  it('control: a probe of a machine with another host name is not used', async () => {
    const w = world(probe({ hostname: 'nas', inventory: { hostname: 'nas' } as never }));
    expect({ answer: await w.fix(), ran: w.ran }).toEqual({ answer: 'no_probe', ran: [] });
  });
});
