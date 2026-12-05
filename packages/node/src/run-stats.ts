/**
 * Live usage of the node's run containers (SPEC §4.7.1 "usage vs requests vs limits per run", task 277): CPU and
 * memory per run from Docker's one-shot stats, reported in the heartbeat as `run_stats`. CPU is the share of the
 * node's CPUs (100 = one full core, like `docker stats`) since the previous measurement of the same container; the
 * first measurement has none (`null`). Memory leaves out the reclaimable page cache (`inactive_file`), like
 * `docker stats`.
 */
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './docker/engine.js';
import { cgroupPeakMb, containerPeakPaths, readCgroupFile, type CgroupRead, type RunPeaks } from './run-peaks.js';

export interface RunStat {
  cpu_pct: number | null;
  memory_mb: number;
  /** Highest memory of the run so far (task VM-441): its cgroup's high-water mark, else the highest sample. */
  peak_mb?: number;
}

interface ApiContainer {
  Id: string;
  Labels?: Record<string, string>;
}

interface ApiStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats?: { usage?: number; stats?: { inactive_file?: number } };
  pids_stats?: { current?: number };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export class RunStatsCollector {
  private readonly prev = new Map<string, { total: number; system: number }>();

  constructor(
    private readonly engine: Pick<DockerEngine, 'json'>,
    /** Only this node's runs (`vibem.node`); containers without the label count too (older nodes). */
    private readonly nodeId?: string,
    /** Peak memory per run (task VM-441): every measurement is recorded; the cgroup files are read through `read`. */
    private readonly peaks?: { runs: RunPeaks; read?: CgroupRead; cgroupRoot?: string },
  ) {}

  /** Run id → usage of every running run container. */
  async collect(): Promise<Record<string, RunStat>> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${VIBEM_LABELS.kind}=run`], status: ['running'] }));
    const containers = (await this.engine.json<ApiContainer[]>('GET', `/containers/json?filters=${filters}`)) ?? [];
    const out: Record<string, RunStat> = {};
    const seen = new Set<string>();
    await Promise.all(
      containers.map(async (c) => {
        const runId = c.Labels?.[VIBEM_LABELS.run];
        const node = c.Labels?.[VIBEM_LABELS.node];
        if (!runId || (this.nodeId && node && node !== this.nodeId)) return;
        seen.add(c.Id);
        const s = await this.engine
          .json<ApiStats>('GET', `/containers/${c.Id}/stats?stream=false&one-shot=true`)
          .catch(() => null);
        if (!s) return;
        const memory = memoryMb(s);
        out[runId] = { cpu_pct: this.cpu(c.Id, s), memory_mb: memory };
        if (this.peaks) {
          const read = this.peaks.read ?? readCgroupFile;
          const high = await cgroupPeakMb(read, containerPeakPaths(c.Id, this.peaks.cgroupRoot));
          this.peaks.runs.observe(runId, Math.max(memory, high ?? 0));
          // Processes/threads (VM-758): a sampled peak where the run image reports none.
          this.peaks.runs.observePids(runId, s.pids_stats?.current);
          out[runId].peak_mb = this.peaks.runs.peak(runId) ?? memory;
        }
      }),
    );
    for (const id of this.prev.keys()) if (!seen.has(id)) this.prev.delete(id);
    return out;
  }

  private cpu(id: string, s: ApiStats): number | null {
    const total = s.cpu_stats?.cpu_usage?.total_usage;
    const system = s.cpu_stats?.system_cpu_usage;
    if (total === undefined || system === undefined) return null;
    const prev = this.prev.get(id);
    this.prev.set(id, { total, system });
    if (!prev || system <= prev.system || total < prev.total) return null;
    const cpus = s.cpu_stats?.online_cpus || 1;
    return round1(((total - prev.total) / (system - prev.system)) * cpus * 100);
  }
}

function memoryMb(s: ApiStats): number {
  const usage = s.memory_stats?.usage ?? 0;
  const cache = s.memory_stats?.stats?.inactive_file ?? 0;
  return round1(Math.max(0, usage - cache) / 1024 / 1024);
}
