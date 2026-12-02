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

export class RunPeaks {
  private readonly peaks = new Map<string, number>();

  /** Records a measurement (MB); the peak is the highest seen. */
  observe(runId: string, mb: number | null | undefined): void {
    if (mb === null || mb === undefined || !Number.isFinite(mb)) return;
    const was = this.peaks.get(runId);
    if (was === undefined || mb > was) this.peaks.set(runId, mb);
  }

  /** The current peak of a running run (run monitor), or null. */
  peak(runId: string): number | null {
    return this.peaks.get(runId) ?? null;
  }

  /** The run's peak, forgotten afterwards (its exit). */
  take(runId: string): number | null {
    const peak = this.peaks.get(runId) ?? null;
    this.peaks.delete(runId);
    return peak;
  }
}

/**
 * The peak a `run.exit` reports: the recorded one; a run killed for memory reached its limit, so at least that.
 */
export function exitPeak(peak: number | null, limitMb: number | null, oom: boolean): number | null {
  if (oom && limitMb !== null) return Math.max(peak ?? 0, limitMb);
  return peak;
}
