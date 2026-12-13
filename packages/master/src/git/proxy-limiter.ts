/**
 * Concurrency limit of the master's git proxy (task VM-857). Every clone, fetch and push of every run goes through
 * the proxy, and the master may sit in a small container (a Pi 5, 768 MB), so pack transfers (`POST
 * …/git-upload-pack`, `POST …/git-receive-pack`) take a slot: at most `git.proxy_max_active` run at once, the next
 * `git.proxy_max_queued` wait in arrival order (at most `git.proxy_queue_wait_s`), anything beyond is refused at once
 * with a message saying why. A slot lives at most `git.proxy_op_timeout_min`. The limits are read on every admission,
 * so a config change applies to the next operation. Counters and the live operations feed `GET /system/git-proxy`.
 */
import type { GitProxyOperation, GitProxyStats } from '@vibem/shared';

export interface GitProxyLimits {
  maxActive: number;
  maxQueued: number;
  queueWaitMs: number;
  opTimeoutMs: number;
}

export const DEFAULT_GIT_PROXY_LIMITS: GitProxyLimits = {
  maxActive: 4,
  maxQueued: 50,
  queueWaitMs: 600_000,
  opTimeoutMs: 30 * 60_000,
};

export interface GitProxyOpInfo {
  run_id: string;
  project: string;
  repo: string;
  service: 'upload-pack' | 'receive-pack';
}

/** Why an operation got no slot: the queue is full, or it waited longer than `git.proxy_queue_wait_s`. */
export class GitProxyBusyError extends Error {
  constructor(
    readonly reason: 'queue_full' | 'wait_timeout',
    message: string,
  ) {
    super(message);
  }
}

/** A held slot: count the bytes it moves, release it once (later calls are no-ops). */
export interface GitProxySlot {
  readonly opTimeoutMs: number;
  /** Bytes sent to the client (`down`) or taken from it (`up`). */
  bytes(direction: 'down' | 'up', n: number): void;
  /**
   * `outcome`: `timeout` = ended by `git.proxy_op_timeout_min`, `error` = failed upstream, `gone` = the client closed the
   * connection first (counted as an error); `reason` names an upstream error for the run's trace (VM-1570).
   */
  release(outcome?: 'ok' | 'error' | 'timeout' | 'gone', reason?: string): void;
  /** The proxy's view of a stalled, cut or abandoned transfer, for the run's trace (VM-1716; absent: not traced). */
  view?(detail: string): void;
}

interface Op extends GitProxyOpInfo {
  id: number;
  state: 'active' | 'queued';
  since: number;
  queued_at: number;
  bytes_down: number;
  bytes_up: number;
}

interface Waiter {
  op: Op;
  admit(): void;
  fail(err: GitProxyBusyError): void;
}

export class GitProxyLimiter {
  private readonly active = new Map<number, Op>();
  private readonly queue: Waiter[] = [];
  private nextId = 1;
  private readonly startedAt: number;
  private readonly totals = {
    served: 0,
    errors: 0,
    queued: 0,
    rejected_full: 0,
    wait_timeouts: 0,
    op_timeouts: 0,
    aborted_waiting: 0,
  };
  private bytesDown = 0;
  private bytesUp = 0;
  private peakActive = 0;
  private peakQueued = 0;
  private waitMax = 0;
  private waitLast = 0;

  constructor(
    private readonly limits: () => GitProxyLimits = () => DEFAULT_GIT_PROXY_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  /** True when a new operation would be refused right now (the queue is full): `info/refs` answers early with it. */
  saturated(): { message: string } | undefined {
    const l = this.limits();
    if (this.active.size < l.maxActive || this.queue.length < l.maxQueued) return undefined;
    return { message: this.busyMessage('queue_full', l) };
  }

  /**
   * Waits for a slot. Rejects with {@link GitProxyBusyError} when the queue is full or the wait is over; `signal`
   * (the client went away) drops a waiting operation silently (rejects with the signal's reason).
   */
  acquire(
    info: GitProxyOpInfo,
    signal?: AbortSignal,
    /** Told when the operation has to wait (VM-1570: the run's git proxy trace): its place in the queue. */
    onQueued?: (position: number, active: number) => void,
  ): Promise<GitProxySlot> {
    const l = this.limits();
    const at = this.now();
    const op: Op = {
      ...info,
      id: this.nextId++,
      state: 'queued',
      since: at,
      queued_at: at,
      bytes_down: 0,
      bytes_up: 0,
    };
    if (this.active.size < l.maxActive && this.queue.length === 0) return Promise.resolve(this.start(op));
    if (this.queue.length >= l.maxQueued) {
      this.totals.rejected_full++;
      return Promise.reject(new GitProxyBusyError('queue_full', this.busyMessage('queue_full', l)));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    this.totals.queued++;
    return new Promise<GitProxySlot>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
      };
      const waiter: Waiter = {
        op,
        admit: () => {
          cleanup();
          resolve(this.start(op));
        },
        fail: (err) => {
          cleanup();
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        this.totals.wait_timeouts++;
        waiter.fail(new GitProxyBusyError('wait_timeout', this.busyMessage('wait_timeout', this.limits())));
      }, l.queueWaitMs);
      timer.unref?.();
      const onAbort = () => {
        this.totals.aborted_waiting++;
        cleanup();
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
      this.peakQueued = Math.max(this.peakQueued, this.queue.length);
      onQueued?.(this.queue.length, this.active.size);
    });
  }

  private start(op: Op): GitProxySlot {
    const at = this.now();
    const waited = at - op.queued_at;
    this.waitLast = waited;
    this.waitMax = Math.max(this.waitMax, waited);
    op.state = 'active';
    op.since = at;
    this.active.set(op.id, op);
    this.peakActive = Math.max(this.peakActive, this.active.size);
    let released = false;
    return {
      opTimeoutMs: this.limits().opTimeoutMs,
      bytes: (direction, n) => {
        if (direction === 'down') {
          op.bytes_down += n;
          this.bytesDown += n;
        } else {
          op.bytes_up += n;
          this.bytesUp += n;
        }
      },
      release: (outcome = 'ok') => {
        if (released) return;
        released = true;
        this.active.delete(op.id);
        if (outcome === 'ok') this.totals.served++;
        else if (outcome === 'timeout') this.totals.op_timeouts++;
        else this.totals.errors++;
        this.drain();
      },
    };
  }

  /** Admits waiting operations while there are free slots (also after the limit was raised). */
  private drain(): void {
    const l = this.limits();
    while (this.queue.length && this.active.size < l.maxActive) this.queue[0]!.admit();
  }

  private busyMessage(reason: 'queue_full' | 'wait_timeout', l: GitProxyLimits): string {
    const state =
      `${this.active.size} git operation${this.active.size === 1 ? '' : 's'} running ` +
      `(git.proxy_max_active = ${l.maxActive}), ${this.queue.length} waiting (git.proxy_max_queued = ${l.maxQueued})`;
    return reason === 'queue_full'
      ? `VibeMachine git proxy is busy: ${state}. Try again in a minute.`
      : `VibeMachine git proxy is busy: waited ${Math.round(l.queueWaitMs / 1000)} s for a free slot ` +
          `(git.proxy_queue_wait_s); ${state}. Try again in a minute.`;
  }

  stats(): GitProxyStats {
    const l = this.limits();
    const at = this.now();
    const row = (op: Op): GitProxyOperation => ({
      id: op.id,
      run_id: op.run_id,
      project: op.project,
      repo: op.repo,
      service: op.service,
      state: op.state,
      since: new Date(op.since).toISOString(),
      seconds: Math.max(0, Math.round((at - op.since) / 1000)),
      bytes_down: op.bytes_down,
      bytes_up: op.bytes_up,
    });
    return {
      limits: {
        max_active: l.maxActive,
        max_queued: l.maxQueued,
        queue_wait_s: Math.round(l.queueWaitMs / 1000),
        op_timeout_min: Math.round(l.opTimeoutMs / 60_000),
      },
      active: this.active.size,
      queued: this.queue.length,
      peak_active: this.peakActive,
      peak_queued: this.peakQueued,
      wait_ms: { last: this.waitLast, max: this.waitMax },
      bytes_down: this.bytesDown,
      bytes_up: this.bytesUp,
      totals: { ...this.totals },
      since: new Date(this.startedAt).toISOString(),
      operations: [...[...this.active.values()].map(row), ...this.queue.map((w) => row(w.op))],
    };
  }
}
