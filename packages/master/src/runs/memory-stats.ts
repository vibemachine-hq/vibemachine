/**
 * Memory from data (task VM-442, part 2 of VM-323): the peak memory each run recorded (`resources_used`, VM-441)
 * summed up per mode and overall, with a suggested project memory request and limit.
 */
import { MEMORY_SUGGESTION_MIN_RUNS, type PeakMemoryStats, type ProjectMemoryStats, type Run } from '@vibem/shared';
import { ENDED_RUN_STATUSES } from './service.js';

/** Nearest-rank percentile of sorted values (`p` in 0–100). */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/** The peak memory of runs that measured it; null when none did. */
export function peakMemory(runs: readonly Pick<Run, 'resources_used'>[]): PeakMemoryStats | null {
  const peaks: number[] = [];
  let oom = 0;
  for (const r of runs) {
    const used = r.resources_used;
    if (!used) continue;
    if (used.oom) oom++;
    if (used.peak_memory_mb !== null) peaks.push(used.peak_memory_mb);
  }
  if (!peaks.length) return null;
  peaks.sort((a, b) => a - b);
  return {
    runs: peaks.length,
    p50_mb: percentile(peaks, 50),
    p95_mb: percentile(peaks, 95),
    max_mb: peaks[peaks.length - 1]!,
    oom,
  };
}

/** Peak processes/threads of runs that measured it (VM-758) and how many hit their pids limit; null when none did. */
export function peakPids(
  runs: readonly Pick<Run, 'resources_used'>[],
): { runs: number; p95: number; max: number; limit_hit: number } | null {
  const peaks: number[] = [];
  let hit = 0;
  for (const r of runs) {
    const used = r.resources_used;
    if (!used) continue;
    if ((used.pids_refused ?? 0) > 0) hit++;
    if (used.pids_peak !== null && used.pids_peak !== undefined) peaks.push(used.pids_peak);
  }
  if (!peaks.length && !hit) return null;
  peaks.sort((a, b) => a - b);
  return { runs: peaks.length, p95: percentile(peaks, 95), max: peaks.at(-1) ?? 0, limit_hit: hit };
}

/** Up to the next 128 MB, at least `min`. */
const roundUp = (mb: number, min: number) => Math.max(min, Math.ceil(mb / 128) * 128);

/** `GET /projects/:id/memory-stats`: the newest `last` ended runs of the project (any order in). */
export function projectMemoryStats(runs: readonly Run[], last: number): ProjectMemoryStats {
  const ended = runs
    .filter((r) => ENDED_RUN_STATUSES.has(r.status))
    .sort((a, b) => (b.ended_at ?? b.created_at).localeCompare(a.ended_at ?? a.created_at))
    .slice(0, last);
  const byMode = new Map<string, Run[]>();
  for (const r of ended) byMode.set(r.mode, [...(byMode.get(r.mode) ?? []), r]);
  const modes = [...byMode.entries()]
    .map(([mode, list]) => {
      const stats = peakMemory(list);
      return stats ? { mode, ...stats } : null;
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .sort((a, b) => b.runs - a.runs || a.mode.localeCompare(b.mode));
  const overall = peakMemory(ended);
  const enough = overall !== null && overall.runs >= MEMORY_SUGGESTION_MIN_RUNS;
  // The request covers a typical run (p50), the limit nearly all (p95); both with a quarter of headroom.
  const request = enough ? roundUp(overall.p50_mb * 1.25, 256) : 0;
  return {
    last,
    modes,
    overall,
    suggestion: enough
      ? { request_mb: request, limit_mb: Math.max(request, roundUp(overall.p95_mb * 1.25, 256)) }
      : null,
    reason: enough
      ? null
      : `${overall?.runs ?? 0} of the last ${ended.length} ended runs measured their peak memory; a suggestion needs ${MEMORY_SUGGESTION_MIN_RUNS}`,
  };
}
