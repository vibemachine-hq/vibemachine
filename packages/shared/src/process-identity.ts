/**
 * Who a process id in a lock file belongs to (task VM-2383). Process ids are given out again: after a power cut the
 * boot hands them out from the start, so the id in a leftover lock often belongs to another service. The boot's id and
 * the process's start (Linux `/proc`) name a process for good and need no clock (a small board boots with a wrong one).
 * Elsewhere (macOS), and for locks written without them, the start of the process is compared with the lock's time.
 */
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';

export interface ProcessIdentity {
  /** `/proc/sys/kernel/random/boot_id`. */
  boot_id?: string;
  /** Start of the process in clock ticks since the boot (field 22 of `/proc/<pid>/stat`). */
  pid_start?: string;
}

/** Clock ticks per second in `/proc` (USER_HZ: 100 on every Linux architecture Node runs on). */
const TICKS_PER_S = 100;
/** A process that started at most this long after the lock was written may still have written it (clock changes). */
const START_MARGIN_MS = 60_000;

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** The id of this boot; undefined where the system has none (macOS). */
export function bootId(): string | undefined {
  return read('/proc/sys/kernel/random/boot_id')?.trim() || undefined;
}

function startTicks(pid: number): string | undefined {
  const stat = read(`/proc/${pid}/stat`);
  // The command name is in parentheses and may contain anything; the start is the 20th field after it.
  const start = stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return start && /^\d+$/.test(start) ? start : undefined;
}

export function processIdentity(pid: number): ProcessIdentity {
  const boot_id = bootId();
  const pid_start = startTicks(pid);
  return { ...(boot_id ? { boot_id } : {}), ...(pid_start ? { pid_start } : {}) };
}

/**
 * Whether the running process `pid` is provably not the one that wrote a lock with `written` at `at` (ISO time). False
 * when it cannot be told.
 */
export function pidReused(
  pid: number,
  written: ProcessIdentity & { at: string },
  system: { identity: (pid: number) => ProcessIdentity; uptimeS: () => number; now: () => number } = {
    identity: processIdentity,
    uptimeS: uptime,
    now: Date.now,
  },
): boolean {
  const running = system.identity(pid);
  if (written.boot_id && running.boot_id) {
    if (written.boot_id !== running.boot_id) return true;
    if (written.pid_start && running.pid_start) return written.pid_start !== running.pid_start;
  }
  // No process is older than the boot.
  const startedS = running.pid_start ? Number(running.pid_start) / TICKS_PER_S : 0;
  const startedAt = system.now() - (system.uptimeS() - startedS) * 1000;
  return Date.parse(written.at) + START_MARGIN_MS < startedAt;
}
