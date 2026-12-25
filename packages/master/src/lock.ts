import { closeSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { bootId } from '@vibem/shared/node';

/** Contents of a master lock file. */
export interface MasterLockInfo {
  pid: number;
  host: string;
  started_at: string;
  /** The boot of the machine the holder runs on (Linux, VM-2383). */
  boot_id?: string;
}

export interface MasterLockOptions {
  /** Lock file, e.g. `<data>/master.lock` or `<db>.lock`. */
  file: string;
  /** The holder refreshes the file's mtime this often. */
  heartbeatMs?: number;
  /** A lock whose mtime is older than this is stale (its holder died without cleaning up). */
  staleMs?: number;
  /** How long to wait for a live-looking lock to go stale or disappear before refusing. */
  waitMs?: number;
  /** Clock in ms (tests). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  host?: string;
  pid?: number;
  /** Whether a pid runs on this host (default `process.kill(pid, 0)`). */
  isAlive?: (pid: number) => boolean;
  /** This boot's id (default: the system's). */
  bootId?: string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class MasterLockError extends Error {
  constructor(
    message: string,
    readonly holder: MasterLockInfo | undefined,
  ) {
    super(message);
    this.name = 'MasterLockError';
  }
}

/** Lock files held by this process (two masters in one process — tests — must still exclude each other). */
const heldHere = new Set<string>();

export const LOCK_HEARTBEAT_MS = 10_000;
export const LOCK_STALE_MS = 30_000;
export const LOCK_WAIT_MS = 35_000;
/** Same host, the pid runs: a heartbeat this old is no busy master (a long migration, a stopped clock) any more. */
export const LOCK_SILENT_MS = 600_000;
/** … and the lock must also stay untouched this long while we look (a machine that just woke up beats again). */
export const LOCK_WATCH_MS = 25_000;

/**
 * Single-master lock (SPEC §17.27): two masters on one data dir / database would corrupt each other's state (two
 * outbox dispatchers, two node registries). The holder writes `{pid, host, started_at}` with O_EXCL and touches the
 * file every 10 s. Another master refuses to start unless the lock is provably dead: same host and the pid is gone (or
 * is our own pid — a restarted container is pid 1 again), or the mtime is older than 30 s (another host/container that
 * died). A pid that runs on this host may be another process's by now (after a power cut, VM-2383): the lock is dead
 * when it is from another boot or silent for 10 min, and gets no heartbeat while we watch it for 25 s. A live-looking foreign lock is waited for up to 35 s (a rolling restart), then the start fails.
 */
export class MasterLock {
  private timer: NodeJS.Timeout | undefined;
  private held = false;
  private readonly heartbeatMs: number;
  private readonly staleMs: number;
  private readonly waitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly host: string;
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly bootId: string | undefined;
  /** The mtime last seen on a foreign lock and since when it is unchanged. */
  private seen: { mtime: number; since: number } | undefined;

  constructor(private readonly opts: MasterLockOptions) {
    this.heartbeatMs = opts.heartbeatMs ?? LOCK_HEARTBEAT_MS;
    this.staleMs = opts.staleMs ?? LOCK_STALE_MS;
    this.waitMs = opts.waitMs ?? LOCK_WAIT_MS;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.host = opts.host ?? hostname();
    this.pid = opts.pid ?? process.pid;
    this.isAlive = opts.isAlive ?? pidAlive;
    this.bootId = opts.bootId ?? bootId();
  }

  get file(): string {
    return this.opts.file;
  }

  /** Takes the lock (waiting for a live-looking holder up to `waitMs`) or throws MasterLockError. */
  async acquire(): Promise<void> {
    const deadline = this.now() + this.waitMs;
    this.seen = undefined;
    for (;;) {
      if (this.tryCreate()) break;
      const holder = this.read();
      const reason = this.deadReason(holder);
      if (reason) {
        this.opts.log?.(`taking over a dead master lock (${reason})`, { file: this.file, holder });
        rmSync(this.file, { force: true });
        continue;
      }
      if (this.now() >= deadline) {
        const who = holder ? `pid ${holder.pid} on ${holder.host}, started ${holder.started_at}` : 'unknown holder';
        throw new MasterLockError(
          `another master is using this data (${this.file} held by ${who}); stop it first, or remove the lock file if ` +
            'you are sure no master is running',
          holder,
        );
      }
      await this.sleep(Math.min(1000, this.heartbeatMs));
    }
    this.held = true;
    heldHere.add(this.file);
    this.timer = setInterval(() => this.touch(), this.heartbeatMs);
    this.timer.unref();
  }

  /** Stops the heartbeat and removes the lock file if it is still ours. */
  release(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!this.held) return;
    this.held = false;
    heldHere.delete(this.file);
    const holder = this.read();
    if (holder && holder.pid === this.pid && holder.host === this.host) rmSync(this.file, { force: true });
  }

  /** Refreshes the mtime (exposed for tests; called by the heartbeat timer). */
  touch(): void {
    const t = new Date(this.now());
    try {
      utimesSync(this.file, t, t);
    } catch {
      // Removed under us (owner cleanup): nothing to refresh; the next master will create a new one.
    }
  }

  private tryCreate(): boolean {
    let fd: number;
    try {
      fd = openSync(this.file, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    try {
      const info: MasterLockInfo = {
        pid: this.pid,
        host: this.host,
        started_at: new Date(this.now()).toISOString(),
        ...(this.bootId ? { boot_id: this.bootId } : {}),
      };
      writeSync(fd, `${JSON.stringify(info)}\n`);
    } finally {
      closeSync(fd);
    }
    const t = new Date(this.now());
    utimesSync(this.file, t, t);
    return true;
  }

  private read(): MasterLockInfo | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<MasterLockInfo>;
      if (typeof parsed.pid === 'number' && typeof parsed.host === 'string') return parsed as MasterLockInfo;
    } catch {
      // Unreadable or half-written: judged by its mtime only.
    }
    return undefined;
  }

  /** Why the existing lock may be taken over, or undefined when its holder may be alive. */
  private deadReason(holder: MasterLockInfo | undefined): string | undefined {
    const sameHost = holder?.host === this.host;
    if (holder && sameHost) {
      if (holder.pid === this.pid && !heldHere.has(this.file))
        return 'left by an earlier start of this process/container';
      if (holder.pid !== this.pid && !this.isAlive(holder.pid)) return `pid ${holder.pid} is not running`;
      if (holder.pid === this.pid) return undefined;
    }
    let mtime: number;
    try {
      mtime = statSync(this.file).mtimeMs;
    } catch {
      return 'lock file vanished';
    }
    const now = this.now();
    const age = now - mtime;
    if (holder && sameHost) {
      if (this.seen?.mtime !== mtime) this.seen = { mtime, since: now };
      if (now - this.seen.since < Math.min(LOCK_WATCH_MS, this.waitMs)) return undefined;
      const otherBoot = holder.boot_id !== undefined && this.bootId !== undefined && holder.boot_id !== this.bootId;
      if (otherBoot) return `written before the last boot; pid ${holder.pid} is another process now`;
      if (age <= LOCK_SILENT_MS) return undefined;
      return `no heartbeat for ${Math.round(age / 1000)} s; pid ${holder.pid} is another process now`;
    }
    return age > this.staleMs ? `no heartbeat for ${Math.round(age / 1000)} s` : undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
