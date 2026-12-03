/**
 * Why the previous node process ended (task VM-528): a node that restarts loses every live session (the master ends
 * them `lost`), and its container's state and log are gone with it — so the node keeps a marker in its data dir while
 * it runs and records a crash (an uncaught exception or unhandled rejection) before it dies. At the next start:
 * - no marker → the previous process stopped cleanly (or this is the first start);
 * - a crash record → it crashed, with the error;
 * - a marker without a crash record → it was killed without a chance to say so: SIGKILL from the kernel's OOM killer
 *   (the node container's memory limit), `docker kill`/a Docker or host restart, or a power loss.
 * The finding goes into the node log and the first hello (`previous_exit`), so lost runs say why.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodePreviousExit } from '@vibem/shared';

const MARKER = 'running.json';
const CRASH = 'crash.json';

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
  const limit = opts.memoryLimitMb === undefined ? ownMemoryLimitMb() : opts.memoryLimitMb;
  return {
    cause: 'killed',
    at: null,
    detail:
      `the previous node process (started ${marker.started_at}) was killed without a clean stop: an OOM kill of the ` +
      `node agent${limit !== null ? ` (its memory limit is ${limit} MB)` : ''}, a Docker or host restart, or a power loss`,
  };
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
