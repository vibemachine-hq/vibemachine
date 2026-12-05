/**
 * Live GPU use on a node (SPEC §4.8, task VM-191), for the heartbeat: per GPU its utilisation and used VRAM
 * (`gpu_usage`), per run the VRAM its processes use (`run_vram_mb`), which the master checks against the run's
 * `vram_mb` (`gpu.enforce_vram`).
 *
 * - NVIDIA: `nvidia-smi --query-gpu=pci.bus_id,index,utilization.gpu,memory.used,memory.total`; per process
 *   `nvidia-smi --query-compute-apps=pid,used_memory`.
 * - AMD: sysfs (`gpu_busy_percent`, `mem_info_vram_used`, `mem_info_vram_total` of the PCI device, no tool needed); per
 *   process `rocm-smi --showpids --json` when the node has it.
 * - Intel and others: the GPU is listed without numbers (no tool tells).
 *
 * Processes are mapped to runs by their host PID: Docker's `top` of each running run container lists its processes
 * with the PIDs the host (and so the vendor tool) sees. Tools run only when a GPU of their vendor is present, so the Pi
 * and GPU-less nodes never call them. Every call is a fake in unit tests.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { GpuInfo, NodeGpuUsage } from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './docker/engine.js';
import { realDeviceFs, type DeviceFs } from './devices.js';

const MIB = 1024 * 1024;
const VENDOR_IDS: Record<string, GpuInfo['vendor']> = { '0x10de': 'nvidia', '0x1002': 'amd', '0x8086': 'intel' };
/** SoC render nodes that are not compute GPUs (as in discovery). */
const SOC_DRIVERS = new Set(['v3d', 'vc4']);

export interface GpuUsageIo {
  fs: DeviceFs;
  /** sysfs root (default `/sys`). */
  sys?: string;
  /** Stdout of a vendor tool, or null when it is missing or fails (uncached: usage changes). */
  run(cmd: string, args: readonly string[]): Promise<string | null>;
  /** Run id → host PIDs of the processes in its running container. */
  runPids(): Promise<Map<string, Set<number>>>;
}

export interface GpuUsageReport {
  gpus: NodeGpuUsage[];
  /** Run id → VRAM MB of its processes (only runs with GPU processes). */
  runs: Record<string, number>;
}

/** `0000:01:00.0` / `00000000:01:00.0` → `01:00.0` (nvidia-smi pads the domain to 8 digits). */
const pciBus = (id: string) => id.toLowerCase().split(':').slice(-2).join(':');

const num = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined) return null;
  const t = s.trim();
  if (t === '' || /N\/A|not supported/i.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const round1 = (n: number) => Math.round(n * 10) / 10;

interface NvidiaUsage {
  bus: string;
  index: number | null;
  utilization: number | null;
  used: number | null;
  total: number | null;
}

/** Parses `nvidia-smi --query-gpu=pci.bus_id,index,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaUsage(out: string): NvidiaUsage[] {
  const rows: NvidiaUsage[] = [];
  for (const line of out.split('\n')) {
    const f = line.split(',').map((x) => x.trim());
    if (f.length < 5 || !f[0]!.includes(':')) continue;
    const index = num(f[1]);
    rows.push({ bus: pciBus(f[0]!), index, utilization: num(f[2]), used: num(f[3]), total: num(f[4]) });
  }
  return rows;
}

/** Parses `nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits` → pid → MB. */
export function parseNvidiaApps(out: string): Map<number, number> {
  const apps = new Map<number, number>();
  for (const line of out.split('\n')) {
    const f = line.split(',').map((x) => x.trim());
    const pid = num(f[0]);
    const mb = num(f[1]);
    if (pid === null || mb === null || !Number.isInteger(pid)) continue;
    apps.set(pid, (apps.get(pid) ?? 0) + mb);
  }
  return apps;
}

/**
 * Parses `rocm-smi --showpids --json`: `{"system": {"PID1234": "python3, 1, 268435456, 0, 0"}}` (name, GPUs, VRAM
 * bytes, SDMA, CU occupancy) → pid → MB. Unknown shapes give nothing.
 */
export function parseRocmPids(out: string): Map<number, number> {
  const apps = new Map<number, number>();
  let json: unknown;
  try {
    json = JSON.parse(out);
  } catch {
    return apps;
  }
  const system = (json as { system?: Record<string, unknown> } | null)?.system;
  if (!system || typeof system !== 'object') return apps;
  for (const [key, value] of Object.entries(system)) {
    const pid = /^PID(\d+)$/.exec(key)?.[1];
    if (!pid || typeof value !== 'string') continue;
    const bytes = num(value.split(',')[2]);
    if (bytes === null) continue;
    apps.set(Number(pid), (apps.get(Number(pid)) ?? 0) + bytes / MIB);
  }
  return apps;
}

interface SysGpu {
  pci: string;
  vendor: GpuInfo['vendor'];
  device: string;
}

/** PCI GPUs with a render node (as discovery lists them), one per PCI device. */
async function sysGpus(fs: DeviceFs, sys: string): Promise<SysGpu[]> {
  const out: SysGpu[] = [];
  const seen = new Set<string>();
  for (const node of (await fs.list(join(sys, 'class/drm'))).sort()) {
    if (!/^renderD\d+$/.test(node)) continue;
    const device = await fs.real(join(sys, 'class/drm', node, 'device'));
    if (!device) continue;
    const driver = (await fs.real(join(device, 'driver')))?.split('/').pop() ?? '';
    if (SOC_DRIVERS.has(driver)) continue;
    const vendor = await fs.read(join(device, 'vendor'));
    if (!vendor) continue;
    const pci = device.split('/').pop() ?? node;
    if (seen.has(pci)) continue;
    seen.add(pci);
    out.push({ pci, vendor: VENDOR_IDS[vendor] ?? 'other', device });
  }
  return out;
}

/** One measurement: every GPU's use, and per run the VRAM of its processes. */
export async function collectGpuUsage(io: GpuUsageIo): Promise<GpuUsageReport> {
  const sys = io.sys ?? '/sys';
  const gpus = await sysGpus(io.fs, sys);
  if (gpus.length === 0) return { gpus: [], runs: {} };
  const hasNvidia = gpus.some((g) => g.vendor === 'nvidia');
  const hasAmd = gpus.some((g) => g.vendor === 'amd');
  const [nvidiaOut, nvidiaAppsOut, rocmOut] = await Promise.all([
    hasNvidia
      ? io.run('nvidia-smi', [
          '--query-gpu=pci.bus_id,index,utilization.gpu,memory.used,memory.total',
          '--format=csv,noheader,nounits',
        ])
      : null,
    hasNvidia ? io.run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']) : null,
    hasAmd ? io.run('rocm-smi', ['--showpids', '--json']) : null,
  ]);
  const nvidia = nvidiaOut ? parseNvidiaUsage(nvidiaOut) : [];
  const report: NodeGpuUsage[] = [];
  for (const g of gpus) {
    const row: NodeGpuUsage = {
      pci: g.pci,
      vendor: g.vendor,
      index: null,
      utilization_pct: null,
      vram_used_mb: null,
      vram_total_mb: null,
    };
    if (g.vendor === 'nvidia') {
      const smi = nvidia.find((n) => n.bus === pciBus(g.pci));
      if (smi) {
        Object.assign(row, {
          index: smi.index,
          utilization_pct: smi.utilization,
          vram_used_mb: smi.used,
          vram_total_mb: smi.total,
        });
      }
    } else if (g.vendor === 'amd') {
      const [busy, used, total] = await Promise.all(
        ['gpu_busy_percent', 'mem_info_vram_used', 'mem_info_vram_total'].map((f) => io.fs.read(join(g.device, f))),
      );
      const u = num(used);
      const t = num(total);
      Object.assign(row, {
        utilization_pct: num(busy),
        vram_used_mb: u === null ? null : Math.round(u / MIB),
        vram_total_mb: t === null || t === 0 ? null : Math.round(t / MIB),
      });
    }
    if (row.utilization_pct !== null) row.utilization_pct = Math.min(100, Math.max(0, row.utilization_pct));
    report.push(row);
  }
  // Per-process VRAM → runs.
  const apps = new Map<number, number>();
  for (const m of [nvidiaAppsOut ? parseNvidiaApps(nvidiaAppsOut) : null, rocmOut ? parseRocmPids(rocmOut) : null]) {
    for (const [pid, mb] of m ?? []) apps.set(pid, (apps.get(pid) ?? 0) + mb);
  }
  const runs: Record<string, number> = {};
  if (apps.size > 0) {
    const pids = await io.runPids().catch(() => new Map<string, Set<number>>());
    for (const [runId, set] of pids) {
      let total = 0;
      let found = false;
      for (const pid of set) {
        const mb = apps.get(pid);
        if (mb === undefined) continue;
        total += mb;
        found = true;
      }
      if (found) runs[runId] = round1(total);
    }
  }
  return { gpus: report, runs };
}

interface ApiContainer {
  Id: string;
  Labels?: Record<string, string>;
}

/** Parses Docker's `GET /containers/:id/top` (`Titles` + `Processes`): the PIDs, as the host sees them. */
export function topPids(top: { Titles?: string[]; Processes?: string[][] } | null | undefined): number[] {
  const col = top?.Titles?.findIndex((t) => t.trim().toUpperCase() === 'PID') ?? -1;
  if (col < 0) return [];
  const pids: number[] = [];
  for (const p of top?.Processes ?? []) {
    const n = Number(p[col]);
    if (Number.isInteger(n) && n > 0) pids.push(n);
  }
  return pids;
}

/** Run id → host PIDs of this node's running run containers (Docker `top`). */
export function dockerRunPids(
  engine: Pick<DockerEngine, 'json'>,
  nodeId?: string,
): () => Promise<Map<string, Set<number>>> {
  return async () => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${VIBEM_LABELS.kind}=run`], status: ['running'] }));
    const containers = (await engine.json<ApiContainer[]>('GET', `/containers/json?filters=${filters}`)) ?? [];
    const out = new Map<string, Set<number>>();
    await Promise.all(
      containers.map(async (c) => {
        const runId = c.Labels?.[VIBEM_LABELS.run];
        const node = c.Labels?.[VIBEM_LABELS.node];
        if (!runId || (nodeId && node && node !== nodeId)) return;
        const top = await engine
          .json<{ Titles?: string[]; Processes?: string[][] }>('GET', `/containers/${c.Id}/top`)
          .catch(() => null);
        const set = out.get(runId) ?? new Set<number>();
        for (const pid of topPids(top)) set.add(pid);
        out.set(runId, set);
      }),
    );
    return out;
  };
}

const execFileP = promisify(execFile);

/** The node's GPU usage measurement for the heartbeat (`MetricsOptions.gpuUsage`): real sysfs, tools and Docker. */
export function nodeGpuUsage(engine: Pick<DockerEngine, 'json'>, nodeId?: string): () => Promise<GpuUsageReport> {
  const io: GpuUsageIo = {
    fs: realDeviceFs,
    run: (cmd, args) =>
      execFileP(cmd, [...args], { timeout: 5000, maxBuffer: 1024 * 1024 }).then(
        (r) => r.stdout,
        () => null,
      ),
    runPids: dockerRunPids(engine, nodeId),
  };
  return () => collectGpuUsage(io);
}
