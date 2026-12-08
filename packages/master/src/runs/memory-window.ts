/**
 * Recent memory peaks of active runs (VM-1311, placement `memory_mode: used`): the master keeps each run's live memory
 * samples from its node's heartbeats (`run_stats.memory_mb`, measured at most every 30 s) for the longest window
 * placement may ask for, so a run between two builds counts with the peak of its last minutes, not its last sample.
 * In memory: after a master restart runs count their request until they are measured again.
 */
import type { EventEnvelope, NodeHeartbeat } from '@vibem/shared';

/** The longest window kept (`placement.memory_window_min` max). */
export const MEMORY_WINDOW_MAX_MS = 120 * 60_000;
/** Samples kept per run at most (one per 30 s over the longest window, plus slack for faster heartbeats). */
const MAX_SAMPLES = 512;

interface Sample {
  at: number;
  mb: number;
}

export class RunMemoryWindow {
  private readonly samples = new Map<string, Sample[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records the run samples of one heartbeat; runs it no longer reports are dropped after the longest window. */
  observe(heartbeat: Pick<NodeHeartbeat, 'run_stats'>, at = this.now()): void {
    for (const [runId, stats] of Object.entries(heartbeat.run_stats ?? {})) {
      if (typeof stats?.memory_mb !== 'number' || !Number.isFinite(stats.memory_mb)) continue;
      const list = this.samples.get(runId) ?? [];
      list.push({ at, mb: stats.memory_mb });
      if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES);
      this.samples.set(runId, list);
    }
    this.prune(at);
  }

  /** A `node.heartbeat` event of the bus (its payload carries the stamped heartbeat). */
  onEvent(event: EventEnvelope): void {
    if (event.type !== 'node.heartbeat') return;
    const heartbeat = (event.data as { heartbeat?: Pick<NodeHeartbeat, 'run_stats'> } | undefined)?.heartbeat;
    if (heartbeat) this.observe(heartbeat);
  }

  /** The run's highest sample within the last `windowMs`, or null when it has none there. */
  peakMb(runId: string, windowMs: number, now = this.now()): number | null {
    const list = this.samples.get(runId);
    if (!list) return null;
    let peak: number | null = null;
    for (const s of list) if (now - s.at <= windowMs && (peak === null || s.mb > peak)) peak = s.mb;
    return peak;
  }

  forget(runId: string): void {
    this.samples.delete(runId);
  }

  private prune(now: number): void {
    for (const [runId, list] of this.samples) {
      const keep = list.filter((s) => now - s.at <= MEMORY_WINDOW_MAX_MS);
      if (keep.length === 0) this.samples.delete(runId);
      else if (keep.length !== list.length) this.samples.set(runId, keep);
    }
  }
}
