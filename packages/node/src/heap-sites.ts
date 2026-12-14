/**
 * Where the node's live heap was allocated (task VM-1917). A fatal heap OOM leaves a diagnostic report (VM-602) with
 * the heap by space but no JS stack ("No stack." on the fatal-error path), and a heap snapshot near the limit needs far
 * more memory than is left there — so neither names the retainer. V8's sampling heap profiler does, cheaply: it
 * records the allocation stack of one allocation per {@link SAMPLING_INTERVAL_BYTES} and drops a sample when its
 * object is collected, so the profile is the live heap by allocation site. It runs for the life of the node process;
 * when the live heap (after a major GC) crosses {@link HEAP_SITE_THRESHOLDS} of the heap limit, the top sites go to the
 * node log and to `heap-sites.<time>.json` in the process dir (the newest {@link HEAP_SITES_KEPT} are kept). After a
 * fatal OOM the next start names the top sites of the last file in the crash detail (restart-cause.ts), so the
 * failure diagnosis says what held the heap. `VIBEM_NODE_HEAP_SITES=0` turns it off.
 */
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { heapLiveBytes } from './heap-live.js';

/** One allocation per this many bytes is sampled (V8's default is 512 KiB; the cost is one stack walk per sample). */
export const SAMPLING_INTERVAL_BYTES = 512 * 1024;
/** Shares of the heap limit at which the live heap's sites are written (each once until the heap falls well below). */
export const HEAP_SITE_THRESHOLDS = [0.5, 0.65, 0.8] as const;
/** A threshold is armed again when the live heap falls this far below it. */
const REARM_BELOW = 0.15;
/** `heap-sites.*.json` files kept in the process dir (newest first). */
export const HEAP_SITES_KEPT = 3;
/** Sites in a file; the log line names the first {@link LOG_SITES}. */
const FILE_SITES = 30;
const LOG_SITES = 5;
const FILE = /^heap-sites\..*\.json$/;
const MB = 1024 * 1024;

/** A node of V8's sampling heap profile (`HeapProfiler.SamplingHeapProfileNode`). */
export interface ProfileNode {
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number };
  selfSize: number;
  children?: ProfileNode[];
}

export interface HeapSite {
  /** `innermost frame ← first frame of the node's own code`, e.g. `concat (buffer) ← FrameDecoder.push (engine.js:554)`. */
  site: string;
  /** Live bytes allocated there (V8's estimate from the samples). */
  bytes: number;
}

export interface HeapSitesFile {
  at: string;
  heap_live_mb: number;
  heap_limit_mb: number;
  /** The threshold crossed (share of the limit). */
  threshold: number;
  sites: { site: string; mb: number }[];
}

/** Code of the node itself (not Node's internals or a dependency): the frame that says which part holds the bytes. */
function ownCode(url: string): boolean {
  return /\/(?:packages\/[\w-]+|app\/[\w-]+)\/(?:src|dist)\//.test(url) && !url.includes('/node_modules/');
}

function frameText(f: ProfileNode['callFrame']): string {
  const name = f.functionName || '(anonymous)';
  if (!f.url) return name;
  const file = f.url
    .replace(/^file:\/\//, '')
    .split('/')
    .slice(-1)[0];
  return `${name} (${file}:${f.lineNumber + 1})`;
}

/** The live heap of a sampling profile by allocation site, biggest first. */
export function heapSites(head: ProfileNode): HeapSite[] {
  const sites = new Map<string, number>();
  const walk = (node: ProfileNode, own: string | undefined) => {
    const here = ownCode(node.callFrame.url) ? frameText(node.callFrame) : own;
    if (node.selfSize > 0) {
      const inner = frameText(node.callFrame);
      const key = here && here !== inner ? `${inner} ← ${here}` : inner;
      sites.set(key, (sites.get(key) ?? 0) + node.selfSize);
    }
    for (const c of node.children ?? []) walk(c, here);
  };
  walk(head, undefined);
  return [...sites].map(([site, bytes]) => ({ site, bytes })).sort((a, b) => b.bytes - a.bytes);
}

/** `site 120 MB, site 80 MB, …` for a log line or a crash detail. */
export function sitesText(sites: readonly { site: string; mb: number }[], n: number): string {
  return sites
    .slice(0, n)
    .map((s) => `${s.site} ${s.mb} MB`)
    .join(', ');
}

/** The newest heap-sites file in `dir` written since `since` (ms), or null. */
export function newestHeapSites(dir: string, since: number): HeapSitesFile | null {
  try {
    const newest = readdirSync(dir)
      .filter((f) => FILE.test(f))
      .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .filter((f) => f.mtime >= since)
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (!newest) return null;
    const parsed = JSON.parse(readFileSync(newest.path, 'utf8')) as HeapSitesFile;
    return Array.isArray(parsed.sites) ? parsed : null;
  } catch {
    return null;
  }
}

/** Where the profile comes from: V8 through the inspector, or a fake in tests. */
export interface SamplingProfiler {
  start(): Promise<void>;
  profile(): Promise<ProfileNode>;
  stop(): void;
}

/** V8's sampling heap profiler of this process (`node:inspector`, no debugger port is opened). */
export function v8SamplingProfiler(intervalBytes = SAMPLING_INTERVAL_BYTES): SamplingProfiler {
  const session = new Session();
  const post = <T>(method: string, params?: object) =>
    new Promise<T>((resolve, reject) =>
      session.post(method, params ?? {}, (err, res) => (err ? reject(err) : resolve(res as T))),
    );
  return {
    async start() {
      session.connect();
      await post('HeapProfiler.startSampling', { samplingInterval: intervalBytes });
    },
    async profile() {
      const res = await post<{ profile: { head: ProfileNode } }>('HeapProfiler.getSamplingProfile');
      return res.profile.head;
    },
    stop() {
      void post('HeapProfiler.stopSampling')
        .catch(() => undefined)
        .finally(() => session.disconnect());
    },
  };
}

export interface HeapSiteWatchOptions {
  dir: string;
  log: (msg: string) => void;
  profiler?: SamplingProfiler;
  /** Live heap in bytes (after the last major GC); default {@link heapLiveBytes}. */
  live?: () => number | undefined;
  /** The heap limit in bytes; default V8's `heap_size_limit`. */
  limit?: () => number;
  now?: () => number;
}

/**
 * Checks the live heap against the thresholds (call it periodically) and writes the top sites when one is crossed.
 */
export class HeapSiteWatch {
  private readonly fired = new Set<number>();
  private busy = false;

  constructor(private readonly opts: HeapSiteWatchOptions & { profiler: SamplingProfiler }) {}

  async check(): Promise<HeapSitesFile | null> {
    if (this.busy) return null;
    const live = (this.opts.live ?? heapLiveBytes)();
    if (live === undefined) return null;
    const limit = (this.opts.limit ?? (() => getHeapStatistics().heap_size_limit))();
    const share = live / limit;
    for (const t of HEAP_SITE_THRESHOLDS) if (share < t - REARM_BELOW) this.fired.delete(t);
    const crossed = HEAP_SITE_THRESHOLDS.filter((t) => share >= t && !this.fired.has(t)).at(-1);
    if (crossed === undefined) return null;
    for (const t of HEAP_SITE_THRESHOLDS) if (t <= crossed) this.fired.add(t);
    this.busy = true;
    try {
      const sites = heapSites(await this.opts.profiler.profile());
      const at = new Date((this.opts.now ?? Date.now)());
      const file: HeapSitesFile = {
        at: at.toISOString(),
        heap_live_mb: Math.round(live / MB),
        heap_limit_mb: Math.round(limit / MB),
        threshold: crossed,
        sites: sites.slice(0, FILE_SITES).map((s) => ({ site: s.site, mb: Math.round((s.bytes / MB) * 10) / 10 })),
      };
      this.write(file, at);
      this.opts.log(
        `node heap: ${file.heap_live_mb} of ${file.heap_limit_mb} MB live (over ${Math.round(crossed * 100)} %); ` +
          `by allocation site: ${sitesText(file.sites, LOG_SITES)}`,
      );
      return file;
    } catch (err) {
      this.opts.log(`node heap: allocation sites not read: ${(err as Error).message}`);
      return null;
    } finally {
      this.busy = false;
    }
  }

  private write(file: HeapSitesFile, at: Date): void {
    const name = `heap-sites.${at.toISOString().replace(/[:.]/g, '')}.json`;
    writeFileSync(join(this.opts.dir, name), JSON.stringify(file), { mode: 0o600 });
    const files = readdirSync(this.opts.dir)
      .filter((f) => FILE.test(f))
      .map((f) => ({ path: join(this.opts.dir, f), mtime: statSync(join(this.opts.dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime || b.path.localeCompare(a.path));
    for (const old of files.slice(HEAP_SITES_KEPT)) rmSync(old.path, { force: true });
  }
}

/**
 * Starts the sampling profiler and checks the live heap every `everyMs`; returns the stop function. Off with
 * `VIBEM_NODE_HEAP_SITES=0`, and a no-op when the inspector cannot sample (logged once).
 */
export function startHeapSiteWatch(
  opts: HeapSiteWatchOptions & { env: Readonly<Record<string, string | undefined>>; everyMs?: number },
): () => void {
  if (opts.env.VIBEM_NODE_HEAP_SITES === '0') return () => undefined;
  const profiler = opts.profiler ?? v8SamplingProfiler();
  const watch = new HeapSiteWatch({ ...opts, profiler });
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  profiler.start().then(
    () => {
      if (stopped) return profiler.stop();
      timer = setInterval(() => void watch.check(), opts.everyMs ?? 30_000);
      timer.unref?.();
    },
    (err: Error) => opts.log(`node heap: the sampling heap profiler did not start: ${err.message}`),
  );
  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    profiler.stop();
  };
}
