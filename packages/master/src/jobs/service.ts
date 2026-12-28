/**
 * Jobs (SPEC §17.20): long-running operations as durable entities. A runner per kind does the work; the service
 * queues jobs, runs master jobs with bounded concurrency, records progress and logs, retries failures with
 * exponential backoff, cancels through an AbortSignal and recovers jobs interrupted by a restart. Jobs that run on
 * a node stay queued here until the node channel dispatches them (M2).
 */
import { JOB_TERMINAL, jobFailedItems, type Job, type JobStatus, type JsonObject } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import type { JobInput, JobKindFilter, JobUpdate } from '../db/repositories/jobs.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

/** What a runner gets for one attempt. */
export interface JobContext {
  job: Job;
  params: JsonObject;
  /** 1-based attempt number. */
  attempt: number;
  /** Aborted on cancel or master shutdown: stop promptly and throw/return. */
  signal: AbortSignal;
  /** Reports progress (0–100, clamped) and an optional message; persisted and published at most once a second. */
  progress(percent: number, message?: string): void;
  /** Appends a log line (secrets redacted, long lines cut; a long log keeps its head and newest lines). */
  log(line: string): void;
}

/**
 * Does the work of one job kind; the returned object becomes `job.result`. Throwing fails the attempt (an object on
 * the error's `result` property becomes the failed job's result; `permanent: true` on it skips the retries).
 */
export type JobRunner = (ctx: JobContext) => Promise<JsonObject | void>;

/**
 * Thrown by a runner whose work cannot happen yet (VM-1851: a tool preinstall on a node without its run image): the
 * job goes back to `queued` with progress `deferred: <message>` and `result`, and is tried again after `retryInMs`
 * (or sooner through {@link JobService.wake}). The attempt does not count: a deferral is not a failure.
 */
export class JobDeferred extends Error {
  constructor(
    message: string,
    readonly retryInMs: number,
    readonly result?: JsonObject,
  ) {
    super(message);
    this.name = 'JobDeferred';
  }
}

export interface JobServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'jobs'> };
  events?: EventBus;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Master jobs running at once (default 1: the Pi is not a server). */
  concurrency?: number | (() => number);
  /** Delay before retry n is `base_ms * 2^(n-1)`, capped at `max_ms`. */
  backoff?: { base_ms: number; max_ms: number };
  /** Redacts secrets in log lines. */
  redact?: (text: string) => string;
  /** Timer functions (tests can stub them). */
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
  onError?: (err: unknown, job: Job) => void;
  /**
   * The kinds this queue takes (task VM-988): a queue of its own for some kinds (`only`), the main queue leaves them
   * out (`except`). Absent = every kind.
   */
  kinds?: JobKindFilter;
}

/** A job's log keeps at most about this many lines: its first {@link JOB_LOG_HEAD} and the newest ones (VM-2907). */
export const JOB_LOG_LIMIT = 2000;
export const JOB_LOG_HEAD = 500;
/** Lines removed at once when the log is full, so that a long output does not trim on every line. */
const JOB_LOG_TRIM = 100;
/** A job log line is cut at this many characters. */
export const JOB_LOG_LINE_MAX = 4000;
const LINE_MAX = JOB_LOG_LINE_MAX;

/**
 * `prefix` + `line` as job log lines that each fit {@link JOB_LOG_LINE_MAX} (VM-1398: a 4000-character output line
 * with a `out| ` prefix lost its last 5 characters to the cut). A long line becomes several, each with the prefix;
 * nothing is lost and a surrogate pair is never split.
 */
export function prefixedLogLines(prefix: string, line: string, max = JOB_LOG_LINE_MAX): string[] {
  const room = Math.max(1, max - prefix.length);
  if (line.length <= room) return [`${prefix}${line}`];
  const out: string[] = [];
  for (let i = 0; i < line.length;) {
    let end = Math.min(line.length, i + room);
    const c = line.charCodeAt(end - 1);
    if (end < line.length && end - 1 > i && c >= 0xd800 && c <= 0xdbff) end--;
    out.push(`${prefix}${line.slice(i, end)}`);
    i = end;
  }
  return out;
}
const PROGRESS_INTERVAL_MS = 1000;
const SHUTDOWN_GRACE_MS = 5000;
const SYSTEM = 'system';

type Outcome =
  | { ok: true; result: JsonObject }
  | { ok: false; error: string; result?: JsonObject; permanent?: boolean }
  | { ok: 'deferred'; reason: string; retryInMs: number; result?: JsonObject };

type Change = 'started' | 'progress' | 'retry_scheduled' | 'cancel_requested' | 'requeued' | 'deferred';

interface Active {
  controller: AbortController;
  done: Promise<void>;
  /** Started by {@link JobService.startNow}: outside the concurrency limit, never queued again (task VM-347). */
  immediate?: boolean;
  /** A {@link JobService.stop} aborted it and gave it its grace time; a second stop does not wait for it again. */
  stopped?: boolean;
}

export class JobService {
  private readonly runners = new Map<string, JobRunner>();
  private readonly active = new Map<string, Active>();
  private readonly now: () => number;
  private readonly limit: () => number;
  private readonly backoff: { base_ms: number; max_ms: number };
  private readonly timers: NonNullable<JobServiceOptions['timers']>;
  private started = false;
  private timer: unknown;

  constructor(private readonly opts: JobServiceOptions) {
    this.now = opts.now ?? Date.now;
    const c = opts.concurrency ?? 1;
    this.limit = () => Math.max(1, typeof c === 'function' ? c() : c);
    this.backoff = opts.backoff ?? { base_ms: 2000, max_ms: 5 * 60_000 };
    this.timers = opts.timers ?? {
      set: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      },
      clear: (h) => clearTimeout(h as NodeJS.Timeout),
    };
  }

  private get repo() {
    return this.opts.db.repos.jobs;
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private publish(type: 'job.created' | 'job.updated' | 'job.finished', job: Job, actor: string, change?: Change) {
    const failed = change ? 0 : jobFailedItems(job).length;
    this.opts.events?.publish({
      type,
      project_id: job.project_id,
      actor,
      // A dry run (e.g. the prune preview) must not read like the real action in Activity (task 355).
      summary: `job ${job.kind}${job.params?.['dry_run'] === true ? ' (preview)' : ''} ${change ?? job.status}${failed ? `, ${failed} item${failed === 1 ? '' : 's'} failed` : ''}`,
      ...(job.node_id ? { node_id: job.node_id } : {}),
      data: { job, ...(change ? { change } : {}) } as unknown as JsonObject,
    });
  }

  /** Registers the runner of a kind; a kind a peer queue takes is registered there (task VM-1130). */
  register(kind: string, runner: JobRunner): void {
    const peer = this.takes(kind) ? undefined : this.peers.find((p) => p.takes(kind));
    if (peer) return peer.register(kind, runner);
    if (this.runners.has(kind)) throw new Error(`job runner ${kind} already registered`);
    this.runners.set(kind, runner);
  }

  kinds(): string[] {
    return [...this.runners.keys()];
  }

  /**
   * Queues of their own (`kinds.only`) that registering, queueing, cancelling and retrying their kinds here goes to
   * (tasks VM-988, VM-1130). Add them before registering runners.
   */
  private readonly peers: JobService[] = [];

  addPeer(peer: JobService): void {
    this.peers.push(peer);
  }

  private owner(job: Job): JobService | undefined {
    return this.takes(job.kind) ? undefined : this.peers.find((p) => p.takes(job.kind));
  }

  /** Whether this queue takes jobs of `kind` (its kind filter). */
  takes(kind: string): boolean {
    const k = this.opts.kinds;
    return (!k?.only || k.only.includes(kind)) && !k?.except?.includes(kind);
  }

  /**
   * Queues a job. With a `key`, an existing job of the same kind + key that is queued, running or succeeded is
   * returned instead (idempotent by key). `reuseActive` also returns a queued/running job of the same kind and
   * scope without a key (one gc at a time). `reuseQueued` returns only a *queued* one: a running job may have read its
   * inputs before the change that asks for another pass (convergence jobs, task 298). `wake` makes a reused queued
   * job that waits for its next attempt (a backoff or a deferral, VM-1851) runnable now.
   */
  enqueue(
    input: JobInput,
    opts: { reuseActive?: boolean; reuseQueued?: boolean; wake?: boolean } = {},
  ): { job: Job; created: boolean } {
    const result = this.atomic(() => {
      if (input.key) {
        const existing = this.repo.findByKey(input.kind, input.key, ['queued', 'running', 'succeeded']);
        if (existing) return { job: existing, created: false };
      }
      if (opts.reuseActive || opts.reuseQueued) {
        const existing = [
          ...(opts.reuseActive ? this.repo.list({ kind: input.kind, status: 'running' }) : []),
          ...this.repo.list({ kind: input.kind, status: 'queued' }),
        ].find(
          (j) =>
            j.scope === input.scope &&
            j.project_id === (input.project_id ?? null) &&
            j.node_id === (input.node_id ?? null),
        );
        if (existing && opts.wake && existing.status === 'queued' && existing.next_attempt_at !== null) {
          const woken = this.repo.transition(existing.id, ['queued'], { next_attempt_at: null });
          if (woken) return { job: woken, created: false, woken: true };
        }
        if (existing) return { job: existing, created: false };
      }
      const job = this.repo.create(input);
      this.publish('job.created', job, input.created_by);
      return { job, created: true };
    });
    // A kind of a peer queue wakes that queue (task VM-1130): callers enqueue through the main one.
    if (result.created || ('woken' in result && result.woken)) (this.owner(result.job) ?? this).schedule();
    return { job: result.job, created: result.created };
  }

  /**
   * Creates a job and runs it at once with `runner` (task VM-347: a command on a node, whose output someone is
   * watching). It does not wait for a free slot and does not take one; `max_attempts` should be 1. A master shutdown
   * or restart fails it instead of queueing it again: the work (e.g. a root command) must never repeat on its own.
   */
  startNow(input: JobInput, runner: JobRunner): Job {
    const job = this.atomic(() => {
      const j = this.repo.create(input);
      this.publish('job.created', j, input.created_by);
      return j;
    });
    this.execute(job, runner);
    return this.repo.get(job.id) ?? job;
  }

  /** Running jobs of a kind on a node. */
  running(kind: string, nodeId: string): number {
    return this.repo.list({ kind, status: 'running' }).filter((j) => j.node_id === nodeId).length;
  }

  /** Resolves when the attempt of a job running in this process has ended (at once when none runs here). */
  async settled(id: string): Promise<void> {
    await this.active.get(id)?.done;
  }

  /** Cancels a queued job at once; a running one is aborted and ends `cancelled` when its runner returns. */
  cancel(job: Job, actor: string): Job {
    const peer = this.owner(job);
    if (peer) return peer.cancel(job, actor);
    if (JOB_TERMINAL.includes(job.status)) {
      throw new HttpError(409, 'invalid_transition', `cannot cancel a job that is ${job.status}`, {
        from: job.status,
      });
    }
    const running = this.active.get(job.id);
    if (job.status === 'running' && running) {
      const updated = this.atomic(() => {
        const j = this.repo.transition(job.id, ['running'], { cancel_requested: true });
        if (j) {
          this.repo.appendLog(j.id, j.attempts, `cancel requested by ${actor}`);
          this.publish('job.updated', j, actor, 'cancel_requested');
        }
        return j;
      });
      running.controller.abort('cancel');
      return updated ?? this.repo.get(job.id) ?? job;
    }
    // Queued, or running somewhere this process does not control (a node, or a stale row): cancel directly.
    const cancelled = this.atomic(() => {
      const j = this.repo.transition(job.id, ['queued', 'running'], {
        status: 'cancelled',
        cancel_requested: true,
        ended_at: this.iso(),
        next_attempt_at: null,
      });
      if (j) {
        this.repo.appendLog(j.id, j.attempts, `cancelled by ${actor}`);
        this.publish('job.finished', j, actor);
      }
      return j;
    });
    if (!cancelled) return this.cancel(this.load(job.id), actor);
    return cancelled;
  }

  /** Queues a failed or cancelled job again with a fresh attempt budget. */
  retry(job: Job, actor: string): Job {
    const peer = this.owner(job);
    if (peer) return peer.retry(job, actor);
    const requeued = this.atomic(() => {
      const j = this.repo.transition(job.id, ['failed', 'cancelled'], {
        status: 'queued',
        attempts: 0,
        error: null,
        result: null,
        cancel_requested: false,
        next_attempt_at: null,
        started_at: null,
        ended_at: null,
        progress: { percent: 0, message: '' },
      });
      if (j) {
        this.repo.appendLog(j.id, 0, `retried by ${actor}`);
        this.publish('job.updated', j, actor, 'requeued');
      }
      return j;
    });
    if (!requeued) {
      const current = this.load(job.id);
      throw new HttpError(409, 'invalid_transition', `cannot retry a job that is ${current.status}`, {
        from: current.status,
      });
    }
    this.schedule();
    return requeued;
  }

  load(id: string): Job {
    const job = this.repo.get(id);
    if (!job) throw HttpError.notFound('job not found');
    return job;
  }

  /**
   * Starts the worker: master jobs left `running` by a crash or kill are queued again (the interrupted attempt
   * counts; out of attempts → failed), then runnable jobs start.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const job of this.repo.byStatus('running')) {
      if (job.runs_on !== 'master' || this.active.has(job.id) || !this.takes(job.kind)) continue;
      this.atomic(() => {
        const exhausted = job.attempts >= job.max_attempts;
        const j = this.repo.transition(job.id, ['running'], {
          status: exhausted ? 'failed' : job.cancel_requested ? 'cancelled' : 'queued',
          ...(exhausted || job.cancel_requested
            ? { ended_at: this.iso(), error: exhausted ? 'interrupted by a master restart' : null }
            : {}),
        });
        if (!j) return;
        this.repo.appendLog(j.id, j.attempts, `master restarted during attempt ${j.attempts}; ${j.status}`);
        if (j.status === 'queued') this.publish('job.updated', j, SYSTEM, 'requeued');
        else this.publish('job.finished', j, SYSTEM);
      });
    }
    this.schedule();
  }

  /** Stops picking jobs; running attempts are aborted and queued again (not counted), waiting up to 5 s. */
  async stop(): Promise<void> {
    this.started = false;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    const running = [...this.active.values()].filter((a) => !a.stopped);
    if (!running.length) return;
    for (const a of running) {
      a.stopped = true;
      a.controller.abort('shutdown');
    }
    await Promise.race([
      Promise.allSettled(running.map((a) => a.done)),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref()),
    ]);
  }

  /** Starts runnable jobs up to the concurrency limit (does not wait for them). Returns the started job ids. */
  tick(): string[] {
    const free = this.limit() - this.counted();
    if (free <= 0) return [];
    const ids: string[] = [];
    for (const job of this.repo.runnable(this.iso(), free + this.active.size, this.opts.kinds)) {
      if (ids.length >= free) break;
      if (this.active.has(job.id)) continue;
      if (this.execute(job)) ids.push(job.id);
    }
    return ids;
  }

  /** Running attempts that take a slot (not {@link startNow}'s). */
  private counted(): number {
    let n = 0;
    for (const a of this.active.values()) if (!a.immediate) n++;
    return n;
  }

  /** Resolves when no attempt is running in this process. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.allSettled([...this.active.values()].map((a) => a.done));
  }

  /** Runs everything runnable now until nothing is left (tests and one-shot tools). */
  async drain(): Promise<void> {
    for (;;) {
      const started = this.tick();
      if (started.length === 0 && this.active.size === 0) return;
      await Promise.race([...this.active.values()].map((a) => a.done));
    }
  }

  /**
   * Arms the wake-up timer: now when work is runnable, else at the earliest backoff expiry. None while every slot is
   * taken: nothing could start, and an expired backoff would fire it again and again (VM-2420); the end of a running
   * job calls this again.
   */
  private schedule(): void {
    if (!this.started) return;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    if (this.counted() >= this.limit()) return;
    if (this.repo.runnable(this.iso(), 1, this.opts.kinds).length > 0) {
      this.timer = this.timers.set(() => {
        this.timer = undefined;
        this.tick();
        this.schedule();
      }, 0);
      return;
    }
    const next = this.repo.nextWakeup(this.opts.kinds);
    if (next !== null) {
      const delay = Math.max(0, Date.parse(next) - this.now());
      this.timer = this.timers.set(
        () => {
          this.timer = undefined;
          this.tick();
          this.schedule();
        },
        Math.min(delay, 2_147_000_000),
      );
    }
  }

  private retryDelay(attempt: number): number {
    return Math.min(this.backoff.max_ms, this.backoff.base_ms * 2 ** Math.max(0, attempt - 1));
  }

  /** Claims a queued job and runs one attempt in the background; false when another worker claimed it. */
  private execute(job: Job, immediate?: JobRunner): boolean {
    const attempt = job.attempts + 1;
    const runner = immediate ?? this.runners.get(job.kind);
    const claimed = this.atomic(() => {
      const j = this.repo.transition(job.id, ['queued'], {
        status: runner ? 'running' : 'failed',
        attempts: attempt,
        started_at: job.started_at ?? this.iso(),
        next_attempt_at: null,
        ...(runner ? {} : { error: `no runner for job kind ${job.kind} on the master`, ended_at: this.iso() }),
      });
      if (!j) return undefined;
      this.repo.appendLog(j.id, attempt, runner ? `attempt ${attempt}/${j.max_attempts} started` : (j.error ?? ''));
      if (runner) this.publish('job.updated', j, SYSTEM, 'started');
      else this.publish('job.finished', j, SYSTEM);
      return j;
    });
    if (!claimed || !runner) return false;

    const controller = new AbortController();
    let lines = this.repo.logCount(job.id);
    let open = true;
    let lastProgress = 0;
    let pendingProgress: { percent: number; message: string } | undefined;
    // A throttled update is written when the interval ends, not only on the runner's next call: a runner that reports
    // a step and then waits minutes must not keep showing the step before it (VM-976: a node.update waiting for its
    // offer showed "checking the images in the registry").
    let trailing: unknown;
    const flushProgress = (force: boolean) => {
      if (!pendingProgress || !open) return;
      const t = this.now();
      if (!force && t - lastProgress < PROGRESS_INTERVAL_MS) {
        trailing ??= this.timers.set(
          () => {
            trailing = undefined;
            flushProgress(true);
          },
          PROGRESS_INTERVAL_MS - (t - lastProgress),
        );
        return;
      }
      if (trailing !== undefined) this.timers.clear(trailing);
      trailing = undefined;
      lastProgress = t;
      const progress = pendingProgress;
      pendingProgress = undefined;
      this.atomic(() => {
        const j = this.repo.transition(job.id, ['running'], { progress });
        if (j) this.publish('job.updated', j, SYSTEM, 'progress');
      });
    };
    const ctx: JobContext = {
      job: claimed,
      params: claimed.params,
      attempt,
      signal: controller.signal,
      progress: (percent, message) => {
        if (!open) return;
        const p = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
        pendingProgress = { percent: p, message: (message ?? '').slice(0, 500) };
        flushProgress(false);
      },
      log: (text) => {
        if (!open) return;
        const redacted = this.opts.redact ? this.opts.redact(String(text)) : String(text);
        for (const raw of redacted.split('\n')) {
          this.repo.appendLog(job.id, attempt, raw.slice(0, LINE_MAX));
          if (++lines > JOB_LOG_LIMIT) {
            const tail = JOB_LOG_LIMIT - JOB_LOG_TRIM - JOB_LOG_HEAD - 1;
            lines = this.opts.db.transaction(() => this.repo.trimLog(job.id, JOB_LOG_HEAD, tail));
          }
        }
      },
    };

    const done = (async () => {
      let outcome: Outcome;
      try {
        const result = await runner(ctx);
        outcome = { ok: true, result: result ?? {} };
      } catch (err) {
        if (err instanceof JobDeferred) {
          outcome = {
            ok: 'deferred',
            reason: err.message,
            retryInMs: err.retryInMs,
            ...(err.result ? { result: err.result } : {}),
          };
        } else {
          // A runner may attach what it learned to the error (`err.result`, e.g. a command's exit code and output).
          const partial = (err as { result?: unknown } | null)?.result;
          outcome = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            // `err.permanent` (e.g. a mirror push blocked by its scan, VM-869): retrying cannot help, fail at once.
            ...((err as { permanent?: unknown } | null)?.permanent === true ? { permanent: true } : {}),
            ...(partial && typeof partial === 'object' && !Array.isArray(partial)
              ? { result: partial as JsonObject }
              : {}),
          };
        }
      }
      flushProgress(true);
      if (trailing !== undefined) this.timers.clear(trailing);
      trailing = undefined;
      open = false;
      this.finish(claimed, attempt, controller.signal, outcome, immediate !== undefined);
    })()
      .catch((err: unknown) => this.opts.onError?.(err, claimed))
      .finally(() => {
        this.active.delete(job.id);
        this.schedule();
      });
    this.active.set(job.id, { controller, done, ...(immediate ? { immediate: true } : {}) });
    return true;
  }

  private finish(job: Job, attempt: number, signal: AbortSignal, outcome: Outcome, immediate = false): void {
    const at = this.iso();
    const reason: unknown = signal.aborted ? signal.reason : undefined;
    let patch: JobUpdate;
    let note: string;
    let change: Change | undefined;
    if (reason === 'shutdown' && immediate) {
      // Never repeated on its own (startNow).
      patch = { status: 'failed', error: 'interrupted by master shutdown', ended_at: at };
      if (!outcome.ok && outcome.result) patch.result = outcome.result;
      note = `attempt ${attempt} interrupted by master shutdown; not repeated`;
    } else if (reason === 'shutdown') {
      // Not the job's fault: the attempt does not count.
      patch = { status: 'queued', attempts: attempt - 1, next_attempt_at: null };
      note = `attempt ${attempt} interrupted by master shutdown; queued again`;
      change = 'requeued';
    } else if (reason === 'cancel') {
      patch = { status: 'cancelled', ended_at: at };
      note = `attempt ${attempt} cancelled`;
    } else if (outcome.ok === 'deferred' && !immediate) {
      // Not done yet and not failed (VM-1851): queued again until the delay, the attempt does not count.
      const delay = Math.max(0, outcome.retryInMs);
      patch = {
        status: 'queued',
        attempts: attempt - 1,
        error: null,
        next_attempt_at: this.iso(this.now() + delay),
        progress: { percent: 0, message: `deferred: ${outcome.reason}`.slice(0, 500) },
        ...(outcome.result ? { result: outcome.result } : {}),
      };
      note = `attempt ${attempt} deferred: ${outcome.reason}; next try in ${Math.round(delay / 1000)} s`;
      change = 'deferred';
    } else if (outcome.ok === 'deferred') {
      patch = { status: 'failed', error: `deferred: ${outcome.reason}`, ended_at: at };
      note = `attempt ${attempt} deferred: ${outcome.reason}; not repeated`;
    } else if (outcome.ok) {
      patch = {
        status: 'succeeded',
        result: outcome.result,
        error: null, // a retry succeeded: the failed attempt stays in the job's log (VM-2432)
        ended_at: at,
        progress: { percent: 100, message: this.repo.get(job.id)?.progress.message ?? '' },
      };
      note = `attempt ${attempt} succeeded`;
    } else if (attempt < job.max_attempts && !outcome.permanent) {
      const delay = this.retryDelay(attempt);
      patch = { status: 'queued', error: outcome.error, next_attempt_at: this.iso(this.now() + delay) };
      note = `attempt ${attempt} failed: ${outcome.error}; retry in ${Math.round(delay / 1000)} s`;
      change = 'retry_scheduled';
    } else {
      patch = {
        status: 'failed',
        error: outcome.error,
        ended_at: at,
        ...(outcome.result ? { result: outcome.result } : {}),
      };
      note = `attempt ${attempt} failed: ${outcome.error}; no attempts left`;
    }
    this.atomic(() => {
      const j = this.repo.transition(job.id, ['running'], patch);
      if (!j) return;
      const line = this.opts.redact ? this.opts.redact(note) : note;
      this.repo.appendLog(j.id, attempt, line.slice(0, LINE_MAX));
      if (change) this.publish('job.updated', j, SYSTEM, change);
      else this.publish('job.finished', j, SYSTEM);
    });
  }
}

export type { JobStatus };
