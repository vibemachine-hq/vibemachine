/**
 * Memory from data (task VM-442, part 2 of VM-323): the peak memory each run recorded (`resources_used`, VM-441)
 * summed up per mode and overall, with a suggested project memory request and limit — and per mode the default
 * request/limit runs get when the config leaves them unset (task VM-974).
 */
import {
  MEMORY_SUGGESTION_MIN_RUNS,
  type PeakMemoryStats,
  type ProjectMemoryStats,
  type Run,
  type RunStatus,
} from '@vibem/shared';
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

/** Runs whose peak counts (task VM-974): ended runs and idle controller/chat sessions (they measured a segment). */
/** The statuses of {@link measuredDone}. */
export const measuredStatuses = (): RunStatus[] => [...ENDED_RUN_STATUSES, 'idle'];
const measuredDone = (r: Pick<Run, 'status'>) => ENDED_RUN_STATUSES.has(r.status) || r.status === 'idle';
const newestFirst = (a: Pick<Run, 'ended_at' | 'created_at'>, b: Pick<Run, 'ended_at' | 'created_at'>) =>
  (b.ended_at ?? b.created_at).localeCompare(a.ended_at ?? a.created_at);

/** Request (p50 × 1.25) and limit (p95 × 1.25, at least the request) from peak stats with enough measured runs. */
export function suggestMemory(stats: PeakMemoryStats | null): { request_mb: number; limit_mb: number } | null {
  if (!stats || stats.runs < MEMORY_SUGGESTION_MIN_RUNS) return null;
  // The request covers a typical run (p50), the limit nearly all (p95); both with a quarter of headroom.
  const request = roundUp(stats.p50_mb * 1.25, 256);
  return { request_mb: request, limit_mb: Math.max(request, roundUp(stats.p95_mb * 1.25, 256)) };
}

/**
 * `GET /projects/:id/memory-stats`: overall the newest `last` ended runs of the project (any order in); per mode the
 * newest `last` of that mode, so rare modes (controllers, chats) are not crowded out by work runs (task VM-974). Idle
 * controller/chat sessions count with the peak they measured so far.
 */
export function projectMemoryStats(runs: readonly Run[], last: number): ProjectMemoryStats {
  const done = runs.filter(measuredDone).sort(newestFirst);
  const ended = done.slice(0, last);
  const byMode = new Map<string, Run[]>();
  for (const r of done) {
    const list = byMode.get(r.mode) ?? [];
    if (list.length < last) list.push(r);
    byMode.set(r.mode, list);
  }
  const modes = [...byMode.entries()]
    .map(([mode, list]) => {
      const stats = peakMemory(list);
      return stats ? { mode, ...stats, suggestion: suggestMemory(stats) } : null;
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .sort((a, b) => b.runs - a.runs || a.mode.localeCompare(b.mode));
  const overall = peakMemory(ended);
  const suggestion = suggestMemory(overall);
  return {
    last,
    modes,
    overall,
    suggestion,
    reason: suggestion
      ? null
      : `${overall?.runs ?? 0} of the last ${ended.length} ended runs measured their peak memory; a suggestion needs ${MEMORY_SUGGESTION_MIN_RUNS}`,
  };
}

/** How many of a mode's newest runs the measured defaults look at (the `vibem run memory` default window). */
export const MEMORY_DEFAULT_WINDOW = 50;

/** What measured history gives a mode when the config leaves its memory request/limit unset (task VM-974). */
export interface MeasuredMemory {
  mode: string;
  runs: number;
  p50_mb: number;
  p95_mb: number;
  request_mb: number;
  limit_mb: number;
}

/** What the measured default reads of a run (`runs.newestMeasured`). */
export type MeasuredRun = Pick<Run, 'mode' | 'status' | 'created_at' | 'ended_at' | 'resources_used'>;

/**
 * The measured memory default of a mode (task VM-974): request p50 × 1.25 and limit p95 × 1.25 of the newest
 * {@link MEMORY_DEFAULT_WINDOW} measured runs of that mode in the project; null below `MEMORY_SUGGESTION_MIN_RUNS`.
 */
export function measuredMemory(runs: readonly MeasuredRun[], mode: string): MeasuredMemory | null {
  const list = runs
    .filter((r) => r.mode === mode && measuredDone(r))
    .sort(newestFirst)
    .slice(0, MEMORY_DEFAULT_WINDOW);
  const stats = peakMemory(list);
  const s = suggestMemory(stats);
  return stats && s ? { mode, runs: stats.runs, p50_mb: stats.p50_mb, p95_mb: stats.p95_mb, ...s } : null;
}

/**
 * Applies the measured default to wanted resources (task VM-974): only where neither the project nor the global config
 * layer sets `resources.requests.memory_mb` / `resources.limits.memory_mb` (`set`, from the config's explain: source
 * `default` = unset); a set value always wins, and a measured request never exceeds a set limit.
 */
export function withMeasuredMemory<
  T extends {
    limits: { memory_mb: number | null };
    requests: { memory_mb: number };
    notes?: string[] | undefined;
  },
>(
  wanted: T,
  set: { request: boolean; limit: boolean },
  measured: MeasuredMemory | null,
): T & { notes?: string[] | undefined } {
  if (!measured || (set.request && set.limit)) return wanted;
  const useLimit = !set.limit;
  const useRequest = !set.request;
  // A set request above the measured limit raises the limit: the owner's request is never cut.
  const limit = useLimit
    ? Math.max(measured.limit_mb, useRequest ? 0 : wanted.requests.memory_mb)
    : wanted.limits.memory_mb;
  const request = useRequest
    ? limit === null
      ? measured.request_mb
      : Math.min(measured.request_mb, limit)
    : wanted.requests.memory_mb;
  const what = [useRequest ? `request ${request} MB` : null, useLimit ? `limit ${limit} MB` : null]
    .filter(Boolean)
    .join(', ');
  return {
    ...wanted,
    limits: { ...wanted.limits, memory_mb: limit },
    requests: { ...wanted.requests, memory_mb: request },
    notes: [
      ...(wanted.notes ?? []),
      `memory ${what} measured from ${measured.runs} ${measured.mode} runs (p50 ${Math.round(measured.p50_mb)} / p95 ${Math.round(measured.p95_mb)} MB × 1.25)`,
    ],
  };
}

/** Which memory keys a config layer above the defaults sets, from `resolveConfig(...).explain` (task VM-974). */
export function memorySetBy(explain: readonly { path: string; source: string }[]): {
  request: boolean;
  limit: boolean;
} {
  const set = (path: string) => (explain.find((e) => e.path === path)?.source ?? 'default') !== 'default';
  return { request: set('resources.requests.memory_mb'), limit: set('resources.limits.memory_mb') };
}
