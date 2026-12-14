/**
 * Why the previous node process ended (task VM-528): a node that restarts loses every live session (the master ends
 * them `lost`), and its container's state and log are gone with it — so the node keeps a marker in its data dir while
 * it runs and records a crash (an uncaught exception or unhandled rejection) before it dies. At the next start:
 * - no marker → the previous process stopped cleanly (or this is the first start);
 * - a crash record → it crashed, with the error;
 * - a marker without a crash record → it was killed without a chance to say so: SIGKILL from the kernel's OOM killer
 *   (the node container's memory limit), `docker kill`/a Docker or host restart, or a power loss.
 * The finding goes into the node log and the first hello (`previous_exit`), so lost runs say why.
 *
 * A fatal error of the runtime (V8 running out of heap) kills the process before any handler runs, so the node also
 * turns on Node's diagnostic report for fatal errors (task VM-602): a few KB in the same private dir with the trigger,
 * the heap by space, RSS and the JS stack. The next start reads the newest report of the previous process into the
 * crash detail, strips the environment from it and keeps the newest {@link REPORTS_KEPT}. A heap snapshot
 * (`--heapsnapshot-near-heap-limit`) was measured instead and dropped: it needs about ten times the used heap, so in a
 * 512 MB node container it turned the V8 abort into a cgroup OOM kill with an empty snapshot.
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodePreviousExit } from '@vibem/shared';
import { newestHeapSites, sitesText } from './heap-sites.js';

const MARKER = 'running.json';
const CRASH = 'crash.json';
/** Diagnostic reports kept in the process dir (newest first). */
export const REPORTS_KEPT = 3;
const REPORT_FILE = /^report\..*\.json$/;

interface Marker {
  pid: number;
  started_at: string;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** The memory limit of the node's own cgroup in MB (cgroup v2 `memory.max`), null when unlimited or unknown. */
export function ownMemoryLimitMb(read: (file: string) => string = (f) => readFileSync(f, 'utf8')): number | null {
  try {
    const raw = read('/sys/fs/cgroup/memory.max').trim();
    if (!/^\d+$/.test(raw)) return null;
    return Math.round(Number(raw) / (1024 * 1024));
  } catch {
    return null;
  }
}

/**
 * Reads what the previous process left in `dir` and starts the marker of this one. Returns null on the first start
 * and after a clean stop.
 */
export function notePreviousExit(
  dir: string,
  opts: { now?: () => number; pid?: number; memoryLimitMb?: number | null } = {},
): NodePreviousExit | null {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = readJson<Marker>(join(dir, MARKER));
  const crash = readJson<{ at?: string; error?: string }>(join(dir, CRASH));
  rmSync(join(dir, CRASH), { force: true });
  const now = (opts.now ?? Date.now)();
  writeFileSync(
    join(dir, MARKER),
    JSON.stringify({ pid: opts.pid ?? process.pid, started_at: new Date(now).toISOString() } satisfies Marker),
  );
  if (crash) {
    return {
      cause: 'crash',
      at: typeof crash.at === 'string' ? crash.at : null,
      detail: `the previous node process crashed: ${String(crash.error ?? 'unknown error').slice(0, 800)}`,
    };
  }
  if (!marker) return null;
  const report = fatalReport(dir, Date.parse(marker.started_at));
  if (report) return { cause: 'crash', at: report.at, detail: report.detail };
  const limit = opts.memoryLimitMb === undefined ? ownMemoryLimitMb() : opts.memoryLimitMb;
  return {
    cause: 'killed',
    at: null,
    detail:
      `the previous node process (started ${marker.started_at}) was killed without a clean stop: an OOM kill of the ` +
      `node agent${limit !== null ? ` (its memory limit is ${limit} MB)` : ''}, a Docker or host restart, or a power loss`,
  };
}

const MB = 1024 * 1024;
const mb = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n / MB) : null);

interface DiagnosticReport {
  header?: { event?: string; trigger?: string; dumpEventTime?: string };
  javascriptHeap?: { usedMemory?: number; memoryLimit?: number; heapSpaces?: Record<string, { used?: number }> };
  resourceUsage?: { rss?: number | string; maxRss?: number | string };
  environmentVariables?: unknown;
}

/** One line about a diagnostic report: the event, the heap against its limit, its biggest spaces, RSS. */
export function reportSummary(r: DiagnosticReport): string {
  const heap = r.javascriptHeap;
  const used = mb(heap?.usedMemory);
  const limit = mb(heap?.memoryLimit);
  const spaces = Object.entries(heap?.heapSpaces ?? {})
    .map(([name, s]) => [name.replace(/_space$/, '').replace(/_/g, ' '), mb(s.used) ?? 0] as const)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, n]) => `${name} ${n} MB`);
  const rss = mb(Number(r.resourceUsage?.rss));
  const parts = [
    used !== null ? `heap ${used}${limit !== null ? ` of ${limit}` : ''} MB used` : null,
    spaces.length ? spaces.join(', ') : null,
    rss !== null ? `RSS ${rss} MB` : null,
  ].filter(Boolean);
  const event = (r.header?.event ?? 'fatal error').replace(/^Allocation failed - /, '');
  return `${event}${parts.length ? ` (${parts.join('; ')})` : ''}`;
}

/**
 * The live heap by allocation site the previous process wrote last (VM-1917, heap-sites.ts): the report itself has no
 * JS stack on a fatal OOM, so this is what names the retainer. Empty without one.
 */
function heapSitesNote(dir: string, since: number): string {
  const sites = newestHeapSites(dir, since);
  if (!sites || sites.sites.length === 0) return '';
  return `; live heap by allocation site at ${sites.heap_live_mb} MB (${sites.at}): ${sitesText(sites.sites, 3)}`;
}

/** Turns on Node's diagnostic report for fatal errors into `dir` (task VM-602); `VIBEM_NODE_REPORTS=0` opts out. */
export function installFatalReports(dir: string, env: Readonly<Record<string, string | undefined>>): boolean {
  if (env.VIBEM_NODE_REPORTS === '0') return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.report.directory = dir;
  process.report.compact = true;
  (process.report as { excludeNetwork?: boolean }).excludeNetwork = true;
  // Ignored on the fatal-error path in Node 22 (the entrypoint passes --report-exclude-env; the next start strips it).
  process.report.excludeEnv = true;
  process.report.reportOnFatalError = true;
  return true;
}

/**
 * The newest diagnostic report written since `since` (ms), summed up; every report is stripped of its environment
 * and made private, and only the newest {@link REPORTS_KEPT} stay. Null without one.
 */
export function fatalReport(dir: string, since: number): { at: string | null; detail: string; path: string } | null {
  let files: { path: string; mtime: number }[];
  try {
    files = readdirSync(dir)
      .filter((f) => REPORT_FILE.test(f))
      .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return null;
  }
  for (const old of files.slice(REPORTS_KEPT)) rmSync(old.path, { force: true });
  let found: { at: string | null; detail: string; path: string } | null = null;
  for (const [i, f] of files.slice(0, REPORTS_KEPT).entries()) {
    const r = readJson<DiagnosticReport>(f.path);
    if (!r) continue;
    if (r.environmentVariables !== undefined) {
      delete r.environmentVariables;
      try {
        writeFileSync(f.path, JSON.stringify(r));
        // Keep the dump time (VM-681): rewritten now, the report would look newer than this start, and the next
        // unclean stop without a report of its own would be blamed on this old fatal error.
        utimesSync(f.path, new Date(f.mtime), new Date(f.mtime));
      } catch {
        // Unwritable: left as it is, the dir is private anyway.
      }
    }
    try {
      chmodSync(f.path, 0o600);
    } catch {
      // Best effort.
    }
    if (i === 0 && f.mtime >= since) {
      const at = r.header?.dumpEventTime;
      found = {
        at: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(Date.parse(at)).toISOString() : null,
        detail:
          `the previous node process died of a fatal error: ${reportSummary(r)}${heapSitesNote(dir, since)} — report ${f.path}`.slice(
            0,
            1000,
          ),
        path: f.path,
      };
    }
  }
  return found;
}

/** A clean stop: the next start finds no marker. */
export function markCleanExit(dir: string): void {
  rmSync(join(dir, MARKER), { force: true });
}

/** Records a crash for the next start (synchronous: the process is about to die). */
export function recordCrash(dir: string, err: unknown, now: () => number = Date.now): void {
  const error = err instanceof Error ? (err.stack ?? err.message) : String(err);
  try {
    writeFileSync(join(dir, CRASH), JSON.stringify({ at: new Date(now()).toISOString(), error: error.slice(0, 4000) }));
  } catch {
    // Nothing more to do: the process dies either way.
  }
}

/**
 * Records an uncaught exception or unhandled rejection before the process dies as Node would (exit code 1); returns a
 * function that removes the handlers.
 */
export function installCrashRecorder(
  dir: string,
  log: (msg: string) => void,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  const onError = (err: unknown) => {
    recordCrash(dir, err);
    log(`node crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    exit(1);
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  return () => {
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  };
}
