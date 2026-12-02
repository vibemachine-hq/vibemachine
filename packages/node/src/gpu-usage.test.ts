// GPU use for the heartbeat (task VM-191): fake sysfs, fake vendor tool output and fake Docker `top`.
import { describe, expect, it } from 'vitest';
import type { DeviceFs } from './devices.js';
import {
  collectGpuUsage,
  dockerRunPids,
  parseNvidiaApps,
  parseNvidiaUsage,
  parseRocmPids,
  topPids,
  type GpuUsageIo,
} from './gpu-usage.js';
import { MetricsCollector, type MetricsProbe } from './metrics.js';

const NV = '/sys/devices/pci0000:00/0000:01:00.0';
const AMD = '/sys/devices/pci0000:00/0000:03:00.0';
const INTEL = '/sys/devices/pci0000:00/0000:00:02.0';
const PI = '/sys/devices/platform/v3d';

/** A tiny sysfs: `class/drm/renderD*` → PCI device dirs with vendor, driver and AMD's counters. */
function sysfs(
  gpus: { dir: string; vendor: string; driver: string; render: string; files?: Record<string, string> }[],
) {
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  for (const g of gpus) {
    files.set(`${g.dir}/vendor`, g.vendor);
    for (const [k, v] of Object.entries(g.files ?? {})) files.set(`${g.dir}/${k}`, v);
    links.set(`/sys/class/drm/${g.render}/device`, g.dir);
    links.set(`${g.dir}/driver`, `/sys/bus/pci/drivers/${g.driver}`);
  }
  const fs: DeviceFs = {
    read: (p) => Promise.resolve(files.get(p) ?? null),
    list: (p) => Promise.resolve(p === '/sys/class/drm' ? [...gpus.map((g) => g.render), 'card0', 'version'] : []),
    real: (p) => Promise.resolve(links.get(p) ?? null),
    exists: () => Promise.resolve(false),
  };
  return fs;
}

const nvidiaGpu = { dir: NV, vendor: '0x10de', driver: 'nvidia', render: 'renderD128' };
const amdGpu = {
  dir: AMD,
  vendor: '0x1002',
  driver: 'amdgpu',
  render: 'renderD129',
  files: {
    gpu_busy_percent: '37',
    mem_info_vram_used: String(3 * 1024 ** 3),
    mem_info_vram_total: String(16 * 1024 ** 3),
  },
};
const intelGpu = { dir: INTEL, vendor: '0x8086', driver: 'i915', render: 'renderD130' };
const piGpu = { dir: PI, vendor: '0x14e4', driver: 'v3d', render: 'renderD131' };

const SMI_GPU = '00000000:01:00.0, 0, 64, 6144, 8192\n';
const SMI_APPS = '4242, 5000\n4243, 1000\n9999, 512\n';

function io(fs: DeviceFs, tools: Record<string, string | null>, pids: Record<string, number[]> = {}) {
  const calls: string[] = [];
  let pidCalls = 0;
  const value: GpuUsageIo = {
    fs,
    run: (cmd, args) => {
      const key = `${cmd} ${args[0]}`;
      calls.push(key);
      return Promise.resolve(tools[key] ?? null);
    },
    runPids: () => {
      pidCalls++;
      return Promise.resolve(new Map(Object.entries(pids).map(([k, v]) => [k, new Set(v)])));
    },
  };
  return { io: value, calls, pidCalls: () => pidCalls };
}

describe('GPU usage parsers (task VM-191)', () => {
  it('parses nvidia-smi query-gpu and compute-apps output; N/A is null', () => {
    expect(parseNvidiaUsage(`${SMI_GPU}00000000:02:00.0, 1, [N/A], [N/A], 4096\nNo devices\n`)).toEqual([
      { bus: '01:00.0', index: 0, utilization: 64, used: 6144, total: 8192 },
      { bus: '02:00.0', index: 1, utilization: null, used: null, total: 4096 },
    ]);
    expect([...parseNvidiaApps(`${SMI_APPS}4242, 100\nbogus\n7, [N/A]\n`)]).toEqual([
      [4242, 5100],
      [4243, 1000],
      [9999, 512],
    ]);
    expect(parseNvidiaApps('').size).toBe(0);
  });

  it('parses rocm-smi --showpids --json; other shapes give nothing', () => {
    const out = JSON.stringify({ system: { PID77: `python3, 1, ${2 * 1024 ** 3}, 0, 0`, PID78: 'x, 1, n/a, 0, 0' } });
    expect([...parseRocmPids(out)]).toEqual([[77, 2048]]);
    expect(parseRocmPids('No KFD PIDs currently running').size).toBe(0);
    expect(parseRocmPids('{"card0": {}}').size).toBe(0);
  });

  it('reads PIDs from Docker top by the PID column', () => {
    expect(
      topPids({
        Titles: ['UID', 'PID', 'PPID', 'CMD'],
        Processes: [
          ['1000', '4242', '1', 'python'],
          ['1000', 'x', '1', 'sh'],
        ],
      }),
    ).toEqual([4242]);
    expect(topPids({ Titles: ['UID'], Processes: [['0']] })).toEqual([]);
    expect(topPids(null)).toEqual([]);
  });
});

describe('collectGpuUsage (task VM-191)', () => {
  it('reports per GPU use from nvidia-smi and sysfs, and per run the VRAM of its processes', async () => {
    const t = io(
      sysfs([nvidiaGpu, amdGpu, intelGpu, piGpu]),
      {
        'nvidia-smi --query-gpu=pci.bus_id,index,utilization.gpu,memory.used,memory.total': SMI_GPU,
        'nvidia-smi --query-compute-apps=pid,used_memory': SMI_APPS,
        'rocm-smi --showpids': JSON.stringify({ system: { PID555: `torch, 1, ${1536 * 1024 ** 2}, 0, 0` } }),
      },
      { RUN_A: [4242, 4243, 1], RUN_B: [555], RUN_C: [12] },
    );
    const report = await collectGpuUsage(t.io);
    expect(report.gpus).toEqual([
      {
        pci: '0000:01:00.0',
        vendor: 'nvidia',
        index: 0,
        utilization_pct: 64,
        vram_used_mb: 6144,
        vram_total_mb: 8192,
      },
      {
        pci: '0000:03:00.0',
        vendor: 'amd',
        index: null,
        utilization_pct: 37,
        vram_used_mb: 3072,
        vram_total_mb: 16384,
      },
      {
        pci: '0000:00:02.0',
        vendor: 'intel',
        index: null,
        utilization_pct: null,
        vram_used_mb: null,
        vram_total_mb: null,
      },
    ]);
    // Host processes (9999) belong to no run; a run without GPU processes is absent.
    expect(report.runs).toEqual({ RUN_A: 6000, RUN_B: 1536 });
  });

  it('runs no tools and asks Docker nothing without GPUs (the Pi)', async () => {
    const t = io(sysfs([piGpu]), {});
    expect(await collectGpuUsage(t.io)).toEqual({ gpus: [], runs: {} });
    expect(t.calls).toEqual([]);
    expect(t.pidCalls()).toBe(0);
  });

  it('an NVIDIA GPU without nvidia-smi is listed without numbers; Docker is not asked without GPU processes', async () => {
    const t = io(sysfs([nvidiaGpu]), {});
    const report = await collectGpuUsage(t.io);
    expect(report.gpus).toEqual([
      {
        pci: '0000:01:00.0',
        vendor: 'nvidia',
        index: null,
        utilization_pct: null,
        vram_used_mb: null,
        vram_total_mb: null,
      },
    ]);
    expect(report.runs).toEqual({});
    expect(t.calls).toHaveLength(2);
    expect(t.pidCalls()).toBe(0);
  });
});

describe('dockerRunPids (task VM-191)', () => {
  it('maps this node’s running run containers to their host PIDs', async () => {
    const paths: string[] = [];
    const engine = {
      json: <T>(_m: string, path: string): Promise<T> => {
        paths.push(path);
        if (path.startsWith('/containers/json')) {
          return Promise.resolve([
            { Id: 'c1', Labels: { 'vibem.run': 'RUN_A', 'vibem.node': 'N1' } },
            { Id: 'c2', Labels: { 'vibem.run': 'RUN_B', 'vibem.node': 'N2' } },
            { Id: 'c3', Labels: {} },
          ] as T);
        }
        return Promise.resolve({ Titles: ['UID', 'PID'], Processes: [['0', '4242']] } as T);
      },
    };
    const pids = await dockerRunPids(engine, 'N1')();
    expect([...pids]).toEqual([['RUN_A', new Set([4242])]]);
    expect(paths.filter((p) => p.endsWith('/top'))).toEqual(['/containers/c1/top']);
  });
});

describe('MetricsCollector GPU usage (task VM-191)', () => {
  const probe: MetricsProbe = {
    cpuTimes: () => [{ user: 1, nice: 0, sys: 1, idle: 8, irq: 0 }],
    loadavg: () => [0, 0, 0],
    memory: () => ({ total: 1024 ** 3, free: 512 * 1024 ** 2 }),
    disk: () => Promise.resolve({ total: 1024 ** 3, free: 1024 ** 3 }),
    readFile: () => Promise.reject(new Error('none')),
    readdir: () => Promise.reject(new Error('none')),
    exec: () => Promise.reject(new Error('none')),
    dockerPing: () => Promise.resolve(true),
  };

  it('carries the latest measurement as gpu_usage and run_vram_mb, measured at most every gpuEveryMs', async () => {
    let clock = 0;
    let calls = 0;
    const metrics = new MetricsCollector({
      probe,
      now: () => clock,
      gpuUsage: () => {
        calls++;
        return Promise.resolve({
          gpus: [
            {
              pci: '0000:01:00.0',
              vendor: 'nvidia',
              index: 0,
              utilization_pct: calls,
              vram_used_mb: 1,
              vram_total_mb: 8,
            },
          ],
          runs: { RUN_A: 100 * calls },
        });
      },
    });
    const first = await metrics.collect();
    expect(first.gpu_usage).toBeUndefined();
    await metrics.gpuSettled();
    clock = 10_000;
    const second = await metrics.collect();
    expect(second.gpu_usage?.[0]?.utilization_pct).toBe(1);
    expect(second.run_vram_mb).toEqual({ RUN_A: 100 });
    expect(calls).toBe(1);
    clock = 30_000;
    await metrics.collect();
    await metrics.gpuSettled();
    expect(calls).toBe(2);
    expect((await metrics.collect()).run_vram_mb).toEqual({ RUN_A: 200 });
  });

  it('sends nothing on a node without GPUs', async () => {
    const metrics = new MetricsCollector({ probe, gpuUsage: () => Promise.resolve({ gpus: [], runs: {} }) });
    await metrics.collect();
    await metrics.gpuSettled();
    const hb = await metrics.collect();
    expect(hb.gpu_usage).toBeUndefined();
    expect(hb.run_vram_mb).toBeUndefined();
  });
});
