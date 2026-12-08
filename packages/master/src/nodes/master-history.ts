/**
 * The master's own memory history (task VM-723): the node history keeps a node agent's memory (VM-687) and covers the
 * master only when it hosts the in-process node. This samples the master process itself — RSS, V8 heap, live heap,
 * cgroup working set and file cache, limits ({@link processMemory}) — every `everyMs` (15 s) into the same `1m` /
 * `15m` buckets and retention as the node history; `GET /system/history` reads them, the `gc` job prunes them.
 * Task VM-892: with them the event-loop delay (p50/p99 of the window) and the active handle count.
 */
import {
  NODE_HISTORY_KEEP_MS,
  NODE_HISTORY_RESOLUTIONS,
  NODE_HISTORY_STEP_MS,
  nodeHistoryResolutionFor,
  type MasterHistory,
  type NodeHistoryResolution,
} from '@vibem/shared';
import type { ProcessMemory } from '@vibem/node';
import type { MasterSampleInput, MasterSampleRepository } from '../db/repositories/master-samples.js';
import type { LoopSample } from './event-loop.js';
import { bucketStart } from './resource-history.js';

export const MASTER_SAMPLE_EVERY_MS = 15_000;

/** The history values of one process sample. */
export function masterSampleOf(m: ProcessMemory, withNode: boolean, loop: LoopSample = {}): MasterSampleInput {
  const v = (n: number | null | undefined) => (typeof n === 'number' ? n : undefined);
  return {
    rss_mb: m.rss_mb,
    heap_used_mb: v(m.heap_used_mb),
    heap_limit_mb: v(m.heap_limit_mb),
    heap_live_mb: v(m.heap_live_mb),
    used_mb: v(m.used_mb),
    file_mb: v(m.file_mb),
    limit_mb: v(m.limit_mb),
    with_node: withNode,
    loop_p50_ms: loop.loop_p50_ms,
    loop_p99_ms: loop.loop_p99_ms,
    handles: loop.handles,
  };
}

export interface MasterResourceHistoryOptions {
  repo: MasterSampleRepository;
  /** Reads the master process's memory (default `processMemory(realProbe)` from `@vibem/node`, wired in app.ts). */
  sample: () => Promise<ProcessMemory>;
  /** The master hosts the in-process node (`VIBEM_ROLE=master+node`): its memory is the node's too. */
  withNode: boolean;
  /** Event-loop delay and handles since the last sample (VM-892; `EventLoopProbe.read`). */
  loop?: () => LoopSample;
  everyMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
}

export class MasterResourceHistory {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<void> | undefined;

  constructor(private readonly opts: MasterResourceHistoryOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Samples now and then every `everyMs` until {@link stop}. */
  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.opts.everyMs ?? MASTER_SAMPLE_EVERY_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  /** Takes one sample and folds it into its buckets (a sample still running is not doubled). */
  tick(): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = (async () => {
      try {
        const m = await this.opts.sample();
        const ms = this.now();
        const sample = masterSampleOf(m, this.opts.withNode, this.opts.loop?.());
        for (const by of NODE_HISTORY_RESOLUTIONS) this.opts.repo.add(by, bucketStart(ms, by), sample);
      } catch (err) {
        this.opts.onError?.(err);
      }
    })().finally(() => (this.inflight = undefined));
    this.inflight = run;
    return run;
  }

  /** The buckets since `since` (default 24 h ago), at `by` (default: the finest resolution still kept for the range). */
  list(query: { since?: string | undefined; by?: NodeHistoryResolution | undefined }): MasterHistory {
    const now = this.now();
    const parsed = query.since ? Date.parse(query.since) : NaN;
    const since = Number.isFinite(parsed) ? parsed : now - NODE_HISTORY_KEEP_MS['1m'];
    const by = query.by ?? nodeHistoryResolutionFor(since, now);
    return {
      by,
      step_s: NODE_HISTORY_STEP_MS[by] / 1000,
      since: new Date(since).toISOString(),
      samples: this.opts.repo.list(by, bucketStart(since, by)),
    };
  }

  /** Removes buckets past their resolution's retention; returns how many per resolution. */
  gc(): Record<NodeHistoryResolution, number> {
    const now = this.now();
    const out = {} as Record<NodeHistoryResolution, number>;
    for (const by of NODE_HISTORY_RESOLUTIONS) {
      out[by] = this.opts.repo.purge(by, new Date(now - NODE_HISTORY_KEEP_MS[by]).toISOString());
    }
    return out;
  }
}
