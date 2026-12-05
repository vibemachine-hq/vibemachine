/**
 * Peak memory of each run (task VM-441): the run stats collector records every measurement here — the cgroup's own
 * high-water mark where the node can read it (`memory.peak` on cgroup v2, `memory.max_usage_in_bytes` on v1), else the
 * sampled usage — and the run executor takes the peak when the run exits (`run.exit.peak_memory_mb`). A run nothing
 * measured has no peak (null), e.g. one shorter than the sampling interval on a node without cgroup access.
 */
import { readFile } from 'node:fs/promises';

/** Reads a cgroup file; rejects when it does not exist or cannot be read. */
export type CgroupRead = (path: string) => Promise<string>;

export const readCgroupFile: CgroupRead = (path) => readFile(path, 'utf8');

const MB = 1024 * 1024;
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Where a container's memory high-water mark may live, by cgroup layout: v2 with the systemd driver
 * (`system.slice/docker-<id>.scope`), v2 with the cgroupfs driver (`docker/<id>`), and v1.
 */
export function containerPeakPaths(containerId: string, root = '/sys/fs/cgroup'): string[] {
  return [
    `${root}/system.slice/docker-${containerId}.scope/memory.peak`,
    `${root}/docker/${containerId}/memory.peak`,
    `${root}/memory/docker/${containerId}/memory.max_usage_in_bytes`,
  ];
}

/** The first readable high-water mark of `paths` in MB, or null when none can be read (or it is not a number). */
export async function cgroupPeakMb(read: CgroupRead, paths: readonly string[]): Promise<number | null> {
  for (const path of paths) {
    const text = await read(path).catch(() => null);
    if (text === null) continue;
    const bytes = Number(text.trim());
    if (Number.isFinite(bytes) && bytes >= 0) return round1(bytes / MB);
  }
  return null;
}

/** A peak nobody took for this long is forgotten (VM-688): a sample after the exit's take, or a run that never exits here. */
export const RUN_PEAK_STALE_MS = 6 * 60 * 60_000;

export class RunPeaks {
  private readonly peaks = new Map<string, { mb: number; at: number }>();
  private readonly pids = new Map<string, { n: number; at: number }>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** Records a measurement (MB); the peak is the highest seen. */
  observe(runId: string, mb: number | null | undefined): void {
    if (mb === null || mb === undefined || !Number.isFinite(mb)) return;
    const at = this.now();
    this.prune(at);
    const was = this.peaks.get(runId);
    this.peaks.set(runId, { mb: was === undefined || mb > was.mb ? mb : was.mb, at });
  }

  /** The current peak of a running run (run monitor), or null. */
  peak(runId: string): number | null {
    return this.peaks.get(runId)?.mb ?? null;
  }

  /** The run's peak, forgotten afterwards (its exit). */
  take(runId: string): number | null {
    const peak = this.peaks.get(runId)?.mb ?? null;
    this.peaks.delete(runId);
    return peak;
  }

  /** Records a sampled process/thread count (VM-758); the highest is kept like the memory peak. */
  observePids(runId: string, n: number | null | undefined): void {
    if (n === null || n === undefined || !Number.isFinite(n)) return;
    const at = this.now();
    this.prune(at);
    const was = this.pids.get(runId);
    this.pids.set(runId, { n: was === undefined || n > was.n ? n : was.n, at });
  }

  /** The highest sampled process/thread count of the run, forgotten afterwards (its exit); null = none. */
  takePids(runId: string): number | null {
    const n = this.pids.get(runId)?.n ?? null;
    this.pids.delete(runId);
    return n;
  }

  /** Runs with a recorded peak (tests). */
  get size(): number {
    return this.peaks.size;
  }

  /**
   * Drops peaks not measured for {@link RUN_PEAK_STALE_MS}: a heartbeat sample racing the exit re-adds a run after
   * `take`, and a run lost with the node never exits here; neither may stay for the node's lifetime.
   */
  private prune(now: number): void {
    for (const [id, p] of this.peaks) if (now - p.at > RUN_PEAK_STALE_MS) this.peaks.delete(id);
    for (const [id, p] of this.pids) if (now - p.at > RUN_PEAK_STALE_MS) this.pids.delete(id);
  }
}

/**
 * The peak a `run.exit` reports: the recorded one; a run killed for memory reached its limit, so at least that.
 */
export function exitPeak(peak: number | null, limitMb: number | null, oom: boolean): number | null {
  if (oom && limitMb !== null) return Math.max(peak ?? 0, limitMb);
  return peak;
}
