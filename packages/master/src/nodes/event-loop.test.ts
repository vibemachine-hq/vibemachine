// The master's event-loop probe (task VM-892): delay percentiles of the window since the last read, and handles.
import { describe, expect, it } from 'vitest';
import { EventLoopProbe, activeHandles } from './event-loop.js';

describe('EventLoopProbe (VM-892)', () => {
  it('reads the handle count; delay percentiles only after it measured, reset by each read', async () => {
    const probe = new EventLoopProbe();
    expect(probe.read()).toEqual({ handles: activeHandles() });
    probe.start();
    try {
      // Block the loop for ~120 ms between two timer turns: the histogram sees the delay.
      await new Promise((r) => setTimeout(r, 50));
      const until = Date.now() + 120;
      while (Date.now() < until) {
        /* busy */
      }
      await new Promise((r) => setTimeout(r, 50));
      const first = probe.read();
      expect(first.handles).toBeGreaterThan(0);
      expect(first.loop_p50_ms).toBeGreaterThan(0);
      expect(first.loop_p99_ms).toBeGreaterThanOrEqual(100);
      expect(first.loop_p99_ms!).toBeGreaterThanOrEqual(first.loop_p50_ms!);
    } finally {
      probe.stop();
    }
    expect(probe.read().loop_p99_ms).toBeUndefined();
  });
});
