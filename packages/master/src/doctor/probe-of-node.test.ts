// Which probe is on a node's machine (VM-2437): root commands for a node never run on another machine that merely has
// the same host name. A joined node has no probe any more, so such a probe is most likely a machine being added.
import type { Node, Probe, ProbeCommand, ProbeExecResult } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { NodeUpdatePlans } from '../nodes/update-plan.js';
import { DiagnosticsService, probeOfNode } from './diagnostics.js';

const node = (over: Partial<Node> = {}) =>
  ({
    id: '01JNODE0000000000000000000',
    name: 'raspberrypi',
    status: 'ready',
    arch: 'arm64',
    last_heartbeat: {
      at: '2026-12-22T10:00:00.000Z',
      system: {
        hostname: 'raspberrypi',
        network: {
          addresses: [
            { iface: 'docker0', address: '172.17.0.1' },
            { iface: 'eth0', address: '192.0.2.10' },
            { iface: 'eth0', address: 'fe80::1' },
          ],
        },
      },
    },
    ...over,
  }) as unknown as Node;
const NODE = node();

/** A second machine, added as "living room", with the same default host name. */
const probe = (over: Partial<Probe> = {}) =>
  ({
    id: '01JPROBE000000000000000000',
    name: 'living room',
    hostname: 'raspberrypi',
    arch: 'arm64',
    os: 'linux',
    status: 'connected',
    inventory: null,
    sessions: [],
    ...over,
  }) as unknown as Probe;
/** The probe's inventory with these addresses on `eth0`, next to Docker's bridge. */
const at = (...addresses: string[]) => ({
  inventory: {
    hostname: 'raspberrypi',
    network: [
      { name: 'docker0', addresses: ['172.17.0.1'] },
      { name: 'eth0', addresses },
    ],
  } as unknown as Probe['inventory'],
});
const SAME = at('192.0.2.10', 'fe80::1');
const SETUP = ['01JPROVISION00000000000000'];

describe('probeOfNode', () => {
  const twin = node({ id: '01JNODE0000000000000000001', name: 'attic' });
  const quiet = { last_heartbeat: null };

  it.each<[string, Probe[], Node[]]>([
    ['named like the node', [probe({ name: 'raspberrypi', sessions: SETUP })], [NODE]],
    ['whose name gives the node name', [probe({ name: 'RaspberryPi', hostname: 'x', sessions: SETUP })], [NODE]],
    ['with its host name and an address of the node', [probe(SAME)], [NODE]],
    ['in use by another diagnosis', [probe({ ...SAME, sessions: ['diag-0a1b', 'update-0a1b'] })], [NODE]],
  ])('takes a probe %s', (_name, probes, nodes) => {
    expect(probeOfNode(probes, NODE, nodes)).toEqual({ probe: probes[0], skipped: [] });
  });

  it.each<[string, Probe[], Node[], RegExp]>([
    ['a machine is being set up through', [probe({ ...SAME, sessions: SETUP })], [NODE], /being set up/],
    ['of another architecture', [probe({ ...SAME, arch: 'amd64' })], [NODE], /amd64, the node arm64/],
    ['named like another node', [probe()], [NODE, node({ id: 'n2', name: 'living-room', ...quiet })], /living-room/],
    ['in a test machine', [probe({ test_machine: { run_id: 'r', id: 't' } })], [NODE], /test machine/],
    ['when two nodes have the host name', [probe(SAME)], [NODE, twin], /node attic has this host name too/],
    ['when two probes have the host name', [probe(SAME), probe({ id: 'p2', name: 'x' })], [NODE], /several/],
    // Just added, or its setup was cancelled or failed: no session is open, nothing else tells the machines apart.
    ['without an open setup session, at another address', [probe(at('192.0.2.11', 'fe80::1'))], [NODE], /none of the/],
    ['whose inventory has not come yet', [probe()], [NODE], /none of the/],
    ['of a node that reports no addresses', [probe(SAME)], [node({ last_heartbeat: null })], /none of the/],
    ["at an offline node's old address", [probe(SAME)], [node({ status: 'unreachable' })], /not connected/],
  ])('leaves a probe with the same host name alone: one %s', (_name, probes, nodes, why) => {
    const r = probeOfNode(probes, nodes[0]!, nodes);
    expect(r.probe).toBeUndefined();
    expect(r.skipped).toHaveLength(probes.length);
    expect(r.skipped[0]!.why).toMatch(why);
  });

  it('a probe with another host name or without a connection is not considered', () => {
    const probes = [probe({ hostname: 'nas' }), probe({ status: 'offline' as never })];
    expect(probeOfNode(probes, NODE, [NODE])).toEqual({ skipped: [] });
  });
});

describe('an approved plan for the node', () => {
  function world(p: Probe) {
    const ran: string[] = [];
    const removed: string[] = [];
    const probes = {
      list: () => [p],
      openSession: () => undefined,
      closeSession: () => undefined,
      exec: (_id: string, _s: string, c: ProbeCommand): Promise<ProbeExecResult> => {
        ran.push((c as { script: string }).script);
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
      nodes: { list: () => [NODE], get: () => NODE, getByName: () => NODE, setState: () => NODE },
      activeRuns: () => [],
    });
    const steps = [{ title: 'upgrade', command: { script: 'apt-get -y dist-upgrade' } }];
    return {
      ran,
      removed,
      fix: (target: { node: string } | { probe: string }) =>
        diag.fix({ ...target, reason: 'r', steps, rerun_doctor: false } as never, 'controller:global'),
      update: () => plans.apply(NODE.name, { reason: 'r', downtime: 'none', steps } as never, 'controller:global'),
    };
  }
  const refused = {
    statusCode: 409,
    details: { reason: 'no_probe', skipped_probes: [{ name: 'living room' }] },
    message: expect.stringContaining('probe "living room" (a machine is being set up through it)') as string,
  };

  it('a fix does not run on a namesake that is being set up; naming the probe runs it there', async () => {
    const w = world(probe({ sessions: SETUP }));
    await expect(w.fix({ node: NODE.name })).rejects.toMatchObject(refused);
    expect(w.ran).toEqual([]);
    expect((await w.fix({ probe: 'living room' })).ok).toBe(true);
    expect(w.ran).toEqual(['apt-get -y dist-upgrade']);
  });

  it('an update plan neither runs there nor removes that probe', async () => {
    const w = world(probe({ sessions: SETUP }));
    await expect(w.update()).rejects.toMatchObject(refused);
    expect([w.ran, w.removed]).toEqual([[], []]);
  });

  it('neither runs on a machine that was added but whose setup has not started, or was cancelled', async () => {
    const w = world(probe(at('192.0.2.11')));
    const no_probe = { statusCode: 409, details: { reason: 'no_probe', skipped_probes: [{ name: 'living room' }] } };
    await expect(w.fix({ node: NODE.name })).rejects.toMatchObject(no_probe);
    await expect(w.update()).rejects.toMatchObject(no_probe);
    expect([w.ran, w.removed]).toEqual([[], []]);
  });

  it("both run through a probe added under the node's own name", async () => {
    const w = world(probe({ name: 'raspberrypi', sessions: SETUP }));
    expect((await w.fix({ node: NODE.name })).ok).toBe(true);
    expect(await w.update()).toMatchObject({ ok: true, probe_removed: true });
    expect(w.ran[0]).toBe('apt-get -y dist-upgrade');
  });
});
