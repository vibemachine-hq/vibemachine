/**
 * The master's event-loop health (task VM-892): delay percentiles since the last read (`monitorEventLoopDelay`) and the
 * number of active handles and requests, sampled into the master history with its memory.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;

export interface LoopSample {
  /** Median event-loop delay of the window, ms. */
  loop_p50_ms?: number | undefined;
  /** 99th percentile event-loop delay of the window, ms. */
  loop_p99_ms?: number | undefined;
  /** Active handles and requests (sockets, timers, file handles, …). */
  handles?: number | undefined;
}

const round = (ms: number) => Math.round(ms * 100) / 100;

export class EventLoopProbe {
  private histogram: IntervalHistogram | undefined;

  /** Starts measuring (20 ms resolution, the Node default being 10). */
  start(): void {
    if (this.histogram) return;
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = undefined;
  }

  /** The delay percentiles since the last read (then reset) and the handle count now. */
  read(): LoopSample {
    const out: LoopSample = { handles: activeHandles() };
    const h = this.histogram;
    if (h && h.count > 0) {
      out.loop_p50_ms = round(h.percentile(50) / 1e6);
      out.loop_p99_ms = round(h.percentile(99) / 1e6);
      h.reset();
    }
    return out;
  }
}

/** Active handles and requests of this process (`process.getActiveResourcesInfo`). */
export function activeHandles(): number {
  return process.getActiveResourcesInfo().length;
}
