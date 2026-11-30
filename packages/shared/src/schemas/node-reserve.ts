/** Node reserve defaults and run pressure settings (task VM-130), zod-free for the CLI's light entry. */
/**
 * Default node reserve (task VM-130, decision 69): no CPU (CPU limits only throttle; the host and master keep priority
 * through the lower CPU weight of run containers), 20 GB disk, and an adaptive memory reserve
 * ({@link nodeReserveMemoryMb}). Superseded the fixed 1 CPU / 2048 MB of task 212.
 */
export const NODE_RESERVE_DEFAULT = { cpus: 0, disk_gb: 20 } as const;
/** Bounds of the adaptive memory reserve: at least this much … */
export const NODE_RESERVE_MEMORY_MIN_MB = 768;
/** … 10 % of the node's RAM … */
export const NODE_RESERVE_MEMORY_SHARE = 0.1;
/** … and never more than this. */
export const NODE_RESERVE_MEMORY_MAX_MB = 4096;
/**
 * Default memory reserve of a node with `totalMb` of RAM: max(768 MB, 10 %) capped at 4 GB (Pi 5 8 GB → 806 MB);
 * 768 MB while the total is unknown.
 */
export function nodeReserveMemoryMb(totalMb: number | null): number {
  if (totalMb === null) return NODE_RESERVE_MEMORY_MIN_MB;
  return Math.min(
    NODE_RESERVE_MEMORY_MAX_MB,
    Math.max(NODE_RESERVE_MEMORY_MIN_MB, Math.round(totalMb * NODE_RESERVE_MEMORY_SHARE)),
  );
}

/**
 * How the node's reserve is chosen (task VM-130), for the node page and `vibem node show`: which amounts are the
 * defaults and what those defaults mean.
 */
export function reserveExplanation(settings: {
  reserve?: { cpus?: number; memory_mb?: number; disk_gb?: number } | undefined;
}): string {
  const parts: string[] = [];
  if (settings.reserve?.memory_mb === undefined) {
    parts.push(
      `memory adaptive: max(${NODE_RESERVE_MEMORY_MIN_MB} MB, ${NODE_RESERVE_MEMORY_SHARE * 100} % of RAM), at most ` +
        `${NODE_RESERVE_MEMORY_MAX_MB / 1024} GB`,
    );
  }
  if (settings.reserve?.cpus === undefined) {
    parts.push('CPU 0 by default: runs only get throttled and have a lower CPU weight than the host, master and node');
  }
  const set = (['cpus', 'memory_mb', 'disk_gb'] as const).filter((k) => settings.reserve?.[k] !== undefined);
  if (set.length) parts.push(`set by the owner: ${set.join(', ')}`);
  return `${parts.join('; ')}. Runs without a set limit get the per-run max; the kernel kills run processes first under memory pressure.`;
}

/**
 * Priority of run containers under host pressure (task VM-130): a high OOM score so the kernel kills run processes
 * before the master, the node or other host services (0); a low CPU weight (Docker `CpuShares` 256 ≈ cgroup v2
 * `cpu.weight` 10, systemd `CPUWeight=10`, against the default 1024 / 100 the master and node run with); and
 * `memory.high` a little below the hard limit, so the kernel reclaims a run's memory before it reaches the limit.
 */
export const RUN_OOM_SCORE_ADJ = 800;
export const RUN_CPU_SHARES = 256;
export const RUN_CPU_WEIGHT = 10;
/** `memory.high` of a run with a hard memory limit of `limitMb`: 5 % (at least 64 MB) below it. */
export function runMemoryHighMb(limitMb: number): number {
  return Math.max(Math.round(limitMb / 2), limitMb - Math.max(64, Math.round(limitMb * 0.05)));
}
/** The pressure settings of an agent run's container or unit (`RuntimeLimits`, task VM-130). */
export function runPressureLimits(limitMb: number): { memoryHighMb: number; oomScoreAdj: number; cpuShares: number } {
  return { memoryHighMb: runMemoryHighMb(limitMb), oomScoreAdj: RUN_OOM_SCORE_ADJ, cpuShares: RUN_CPU_SHARES };
}
