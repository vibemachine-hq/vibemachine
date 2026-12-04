/**
 * The live V8 heap (task VM-726): `heapUsed` read right after the last major GC (mark-compact), so garbage is not
 * counted. The heap in use at a random moment (`heap_used_mb`, VM-592) includes garbage the next GC drops; a leak
 * shows as this value rising over hours. Read without pausing anything (unlike a heap snapshot): a `gc`
 * PerformanceObserver callback after each major GC. Undefined until the first major GC of the process.
 */
import { constants, PerformanceObserver } from 'node:perf_hooks';

/** What a `gc` performance entry carries (`detail.kind` since Node 16, `kind` before). */
export interface GcEntry {
  detail?: unknown;
  kind?: number;
}

function gcKind(e: GcEntry): number | undefined {
  const detail = e.detail as { kind?: unknown } | null | undefined;
  return typeof detail?.kind === 'number' ? detail.kind : e.kind;
}

/** Keeps the heap in use after the last major GC of the entries it is given. */
export class HeapLive {
  private last: number | undefined;

  constructor(private readonly heapUsed: () => number = () => process.memoryUsage().heapUsed) {}

  /** A batch of `gc` entries: a major one among them stores the heap in use now. Minor GCs are ignored. */
  onGc(entries: readonly GcEntry[]): void {
    if (entries.some((e) => gcKind(e) === constants.NODE_PERFORMANCE_GC_MAJOR)) this.last = this.heapUsed();
  }

  /** Bytes after the last major GC, undefined before the first one. */
  bytes(): number | undefined {
    return this.last;
  }
}

let shared: HeapLive | undefined;

/**
 * The process-wide live heap (bytes, undefined before the first major GC); the first call starts the observer. The
 * in-process node of a master+node container shares the master's process, so it is the master's heap too.
 */
export function heapLiveBytes(): number | undefined {
  if (!shared) {
    const live = new HeapLive();
    new PerformanceObserver((list) => live.onGc(list.getEntries() as GcEntry[])).observe({ entryTypes: ['gc'] });
    shared = live;
  }
  return shared.bytes();
}
