import { constants } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { HeapLive, heapLiveBytes } from './heap-live.js';

const MAJOR = constants.NODE_PERFORMANCE_GC_MAJOR;
const MINOR = constants.NODE_PERFORMANCE_GC_MINOR;

describe('HeapLive (VM-726)', () => {
  it('stores the heap in use after a major GC only; minor GCs leave it alone', () => {
    let used = 100;
    const live = new HeapLive(() => used);
    expect(live.bytes()).toBeUndefined();
    live.onGc([{ detail: { kind: MINOR } }]);
    expect(live.bytes()).toBeUndefined();
    live.onGc([{ detail: { kind: MINOR } }, { detail: { kind: MAJOR } }]);
    expect(live.bytes()).toBe(100);
    used = 250;
    live.onGc([{ detail: { kind: MINOR } }]);
    expect(live.bytes()).toBe(100);
    // Older entries carry `kind` on the entry itself.
    live.onGc([{ kind: MAJOR }]);
    expect(live.bytes()).toBe(250);
    live.onGc([{ detail: null }, {}]);
    expect(live.bytes()).toBe(250);
  });

  it('the process-wide observer sees a real major GC', async () => {
    heapLiveBytes();
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let bytes: number | undefined;
    for (let i = 0; i < 50 && bytes === undefined; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 20));
      bytes = heapLiveBytes();
    }
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(process.memoryUsage().heapTotal * 2);
  });
});
