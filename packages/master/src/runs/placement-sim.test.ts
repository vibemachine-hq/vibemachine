// Resource-fit placement simulation (task VM-18, SPEC §8): a Pi without GPU and an x86 box with one, the real fit
// check (requests vs allocatable minus active runs), GPU pick (expose, share mode, locks) and least-waste score —
// wired like RunService.place.
import { effectiveNodeResources, type Device, type GpuRequest, type Node, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { pickGpus, spareGpus } from '../nodes/devices.js';
import { explainPlacement, placeRun } from './placement.js';
import {
  requestShare,
  resolveRunResources,
  resourceRefusal,
  type LiveMemory,
  type MemoryCounting,
  type WantedResources,
} from './resources.js';

const GIB = 1024;

function node(name: string, arch: string, cpus: number, ramMb: number, resources: Node['resources']): Node {
  const hb = {
    at: new Date().toISOString(),
    cpus,
    load: [0, 0, 0],
    ram: { total_mb: ramMb, free_mb: ramMb / 2 },
    temperature: 45,
    disk: { total_gb: 200, free_gb: 150 },
  };
  return {
    id: `id-${name}`,
    version: 1,
    name,
    arch,
    status: 'ready',
    labels: {},
    taints: [],
    capacity: { max_runs: 4, min_free_ram_mb: 256, max_temp_c: 85 },
    work_windows: [],
    last_heartbeat: hb,
    vibem_version: '0.4.0',
    settings: {},
    resources,
    effective_resources: effectiveNodeResources(resources, hb as never),
    devices: [],
  } as unknown as Node;
}

function gpu(over: Partial<Device> = {}): Device {
  return {
    id: 'gpu-x86-0',
    version: 1,
    node_id: 'id-x86',
    kind: 'gpu',
    match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
    label: '',
    name: 'NVIDIA 0x2786',
    dev_path: '/dev/dri/renderD128',
    last_seen_at: null,
    connected: true,
    expose: true,
    exclusive: true,
    protect: 'none',
    allowed_projects: [],
    all_projects: true,
    lock_run_id: null,
    share: 'exclusive',
    max_shared_runs: null,
    shared_run_ids: [],
    gpu: { vendor: 'nvidia', model: 'RTX 4060 Ti', vram_mb: 16380, driver: '550', index: 0, unavailable: null },
    ...over,
  } as Device;
}

const activeRun = (id: string, cpus: number, memory_mb: number): Run =>
  ({
    id,
    mode: 'dev',
    status: 'running',
    resources: {
      requests: { cpus, memory_mb, pids: 512, disk_gb: 1 },
      limits: { cpus, memory_mb, pids: 512, disk_gb: 1 },
    },
  }) as unknown as Run;

const wanted = (cpus: number, memory_mb: number): WantedResources => ({
  limits: { cpus: null, memory_mb: null, pids: 1024, disk_gb: 5 },
  requests: { cpus, memory_mb, pids: 512, disk_gb: 1 },
});

interface Cluster {
  nodes: Node[];
  active: Record<string, Run[]>;
  devices: Record<string, Device[]>;
}

/** The placement call RunService.place makes, on an in-memory cluster. */
function place(
  c: Cluster,
  want: WantedResources,
  gpuReq: GpuRequest | null = null,
  prefer: Record<string, string> = {},
  live?: (n: Node) => LiveMemory,
) {
  const running = new Set(Object.values(c.active).flatMap((l) => l.map((r) => r.id)));
  const result = placeRun({
    nodes: c.nodes,
    connected: new Set(c.nodes.map((n) => n.id)),
    runtime: 'docker',
    require: {},
    prefer,
    active: (id) => c.active[id] ?? [],
    countsTowardLimit: () => true,
    resourceRefusal: (n, list) => resourceRefusal(n, want, list, false, live?.(n)),
    fitShare: (n, list) => requestShare(n, resolveRunResources(n, want), list, live?.(n)),
    ...(gpuReq
      ? {
          deviceRefusal: (n: Node) => {
            const res = pickGpus(c.devices[n.id] ?? [], gpuReq, 'project-1', null, (id) => running.has(id));
            return 'short' in res ? `gpu: ${res.short}` : null;
          },
        }
      : { spareGpus: (n: Node) => spareGpus(c.devices[n.id] ?? []) }),
  });
  return { chosen: result.chosen?.node.name ?? null, explain: explainPlacement(result) };
}

function cluster(): Cluster {
  // Pi: 4 cores, 8 GB, allocatable memory 6 GB. x86: 16 cores, 32 GB, one exposed GPU.
  const pi = node('pi', 'arm64', 4, 8 * GIB, { allocatable: { memory_mb: 6 * GIB } });
  const x86 = node('x86', 'amd64', 16, 32 * GIB, { allocatable: { memory_mb: 28 * GIB } });
  return { nodes: [pi, x86], active: {}, devices: { 'id-x86': [gpu()] } };
}

describe('resource-fit placement simulation (VM-18)', () => {
  it('a 4 GB run is refused on the Pi with 3 GB free allocatable and placed on x86; explain names memory', () => {
    const c = cluster();
    c.active['id-pi'] = [activeRun('01RUNPI0000000000000000001', 1, 3 * GIB)];
    const r = place(c, wanted(1, 4 * GIB));
    expect(r.chosen).toBe('x86');
    const pi = r.explain.find((l) => l.startsWith('pi:'))!;
    expect(pi).toContain('not enough allocatable resources');
    expect(pi).toContain('memory: 3072 MB requested by 1 active run + 4096 MB > 6144 MB');
    expect(pi).not.toContain('cpus:');
    expect(r.explain.find((l) => l.startsWith('x86:'))).toMatch(/^x86: chosen/);
  });

  it('a run that fits nowhere is refused on every node, each line naming the short resource', () => {
    const c = cluster();
    // Requests are capped at the run's limit (the per-run max), so busy nodes are what make a run not fit.
    c.active['id-pi'] = [activeRun('01RUNPI0000000000000000001', 1, 3 * GIB)];
    c.active['id-x86'] = [activeRun('01RUNX86000000000000000001', 2, 26 * GIB)];
    const r = place(c, wanted(1, 4 * GIB));
    expect(r.chosen).toBeNull();
    expect(r.explain).toEqual([
      'pi: not enough allocatable resources (memory: 3072 MB requested by 1 active run + 4096 MB > 6144 MB)',
      'x86: not enough allocatable resources (memory: 26624 MB requested by 1 active run + 4096 MB > 28672 MB)',
    ]);
  });

  it('a GPU run lands only on the node with a free exposed GPU', () => {
    const c = cluster();
    const one: GpuRequest = { count: 1 };
    let r = place(c, wanted(1, 2 * GIB), one);
    expect(r.chosen).toBe('x86');
    expect(r.explain.find((l) => l.startsWith('pi:'))).toBe('pi: gpu: needs 1 GPU: the node has no GPU');

    // Not exposed: nowhere.
    c.devices['id-x86'] = [gpu({ expose: false })];
    r = place(c, wanted(1, 2 * GIB), one);
    expect(r.chosen).toBeNull();
    expect(r.explain.find((l) => l.startsWith('x86:'))).toContain('not exposed');

    // Exposed but held by another active run (exclusive): nowhere.
    const holder = activeRun('01RUNGPU000000000000000001', 1, 2 * GIB);
    c.active['id-x86'] = [holder];
    c.devices['id-x86'] = [gpu({ lock_run_id: holder.id })];
    r = place(c, wanted(1, 2 * GIB), one);
    expect(r.chosen).toBeNull();
    expect(r.explain.find((l) => l.startsWith('x86:'))).toContain('none free');

    // Shared by up to 2 runs with one holder: the second run gets it.
    c.devices['id-x86'] = [gpu({ share: 'shared', max_shared_runs: 2, shared_run_ids: [holder.id] })];
    r = place(c, wanted(1, 2 * GIB), one);
    expect(r.chosen).toBe('x86');
    // Full share: nowhere.
    const second = activeRun('01RUNGPU000000000000000002', 1, 2 * GIB);
    c.active['id-x86'] = [holder, second];
    c.devices['id-x86'] = [gpu({ share: 'shared', max_shared_runs: 2, shared_run_ids: [holder.id, second.id] })];
    expect(place(c, wanted(1, 2 * GIB), one).chosen).toBeNull();

    // Too little VRAM: nowhere, and the line says so.
    c.active['id-x86'] = [];
    c.devices['id-x86'] = [gpu()];
    r = place(c, wanted(1, 2 * GIB), { count: 1, min_vram_mb: 24 * GIB });
    expect(r.chosen).toBeNull();
    expect(r.explain.find((l) => l.startsWith('x86:'))).toContain('too little VRAM');
  });

  it('least waste: a small run without GPU prefers the tight fit and leaves the GPU box free', () => {
    const c = cluster();
    const r = place(c, wanted(1, 2 * GIB));
    expect(r.chosen).toBe('pi');
    expect(r.explain.find((l) => l.startsWith('pi:'))).toBe('pi: chosen, score 1 (fit 33% of free +1)');
    expect(r.explain.find((l) => l.startsWith('x86:'))).toBe(
      'x86: eligible, score -1.8 (fit 7% of free +0.2, keeps 1 GPU free −2)',
    );
    // An unexposed GPU is not kept free: only the fit counts, and the Pi still fits tighter.
    c.devices['id-x86'] = [gpu({ expose: false })];
    expect(place(c, wanted(1, 2 * GIB)).explain.find((l) => l.startsWith('x86:'))).toBe(
      'x86: eligible, score 0.2 (fit 7% of free +0.2)',
    );
  });

  it('prefer labels outweigh the fit score', () => {
    const c = cluster();
    c.nodes[1] = { ...c.nodes[1]!, labels: { speed: 'fast' } };
    const r = place(c, wanted(1, 2 * GIB), null, { speed: 'fast' });
    expect(r.chosen).toBe('x86');
  });
});

describe('placement memory mode used (VM-1311)', () => {
  // A 16 GB node, 13 GB allocatable, holding 4 dev runs that reserve 3 GB each and peak at ~250 MB.
  const deck = () => {
    const n = node('deck', 'amd64', 8, 16 * GIB, { allocatable: { memory_mb: 13 * GIB } });
    return { ...n, capacity: { ...n.capacity, max_runs: 8 } };
  };
  const runs = ['A', 'B', 'C', 'D'].map((k) => activeRun(`01RUNDECK00000000000000000${k}`, 1, 3 * GIB));
  const live =
    (mode: MemoryCounting['mode'], fallback: string | null = null) =>
    (n: Node): LiveMemory => ({
      usedMb: () => 250,
      idle: () => false,
      freeMb: n.last_heartbeat?.ram?.free_mb ?? null,
      minFreeMb: n.capacity.min_free_ram_mb,
      counting: {
        mode,
        headroomPct: 30,
        floorMb: 512,
        windowMin: 10,
        peakMb: () => 250,
        fallback,
        pressure: null,
      },
    });

  it('a 5th 3 GB run fits by use, not by reservation; an OOM fallback refuses it again', () => {
    const c: Cluster = { nodes: [deck()], active: { 'id-deck': runs }, devices: {} };
    const reserved = place(c, wanted(1, 3 * GIB), null, {}, live('reserved'));
    expect(reserved.chosen).toBeNull();
    expect(reserved.explain[0]).toContain('memory: 12288 MB held by 4 active runs (reserved 12288 / used 1000 MB)');
    expect(place(c, wanted(1, 3 * GIB), null, {}, live('used')).chosen).toBe('deck');
    const after = place(c, wanted(1, 3 * GIB), null, {}, live('used', 'OOM kill of run X on deck at 09:50 UTC'));
    expect(after.chosen).toBeNull();
    expect(after.explain[0]).toContain('reserved mode: OOM kill of run X on deck at 09:50 UTC');
  });
});
