/**
 * Per-run trace of the master's git proxy (task VM-1570, proposal VM-1567 §3 C): whether a hung clone ever reached the
 * master was unknowable without the owner-only `/system/git-proxy` and the master log. The proxy now writes short lines
 * into the run's system log (step `git`, `vibem run log <run> --system`): the ref advertisement served (status, ms), a
 * pack transfer queued (position), admitted (waited ms), refused, given up by the client while it waited, and ended
 * (outcome, bytes down/up, ms), and on a stall, a cut or a client that gave up the proxy's view of it (VM-1716: upstream
 * bytes read vs written to the client, last read/write, the sockets' kernel queues). Lines name the repo and the service, never a token or URL; the node's own token
 * (post-run push, SSH repos, VM-963) traces under the run it serves, marked `node`. At most {@link TRACE_MAX_LINES} per
 * run and repo in {@link TRACE_WINDOW_MS}; then one line says the rest is left out.
 */

export type GitProxyTraceState = 'info' | 'warn';

/** Where the lines go: the run's system log in the app (unknown ids — terminals, scripts — are ignored there). */
export type GitProxyTraceSink = (runId: string, state: GitProxyTraceState, detail: string) => void;

export const TRACE_MAX_LINES = 12;
export const TRACE_WINDOW_MS = 10 * 60_000;
/** Runs and repos remembered for the rate limit before old windows are dropped. */
const MAX_KEYS = 2000;

export type GitProxyService = 'upload-pack' | 'receive-pack' | 'lfs download' | 'lfs upload';

/** How a traced pack transfer ended: `gone` = the client closed the connection before the answer was complete. */
export type GitProxyOutcome = 'ok' | 'error' | 'timeout' | 'gone';

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1048576).toFixed(1)} MiB`;
}

const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** One pack transfer (`POST …/git-upload-pack` or `…/git-receive-pack`) of a run. */
export interface GitProxyOpTrace {
  /** It waits for a slot: `position` in the queue, `active` transfers running. */
  queued(position: number, active: number): void;
  /** It got a slot after waiting (only logged when it was queued). */
  admitted(): void;
  /** The proxy refused it (busy: queue full or waited too long). */
  refused(reason: string): void;
  /** The client closed the connection while it waited. */
  gone(): void;
  /** The upstream answered (`status`) or failed (`error`). */
  upstream(status: number | undefined, error?: string): void;
  bytes(direction: 'down' | 'up', n: number): void;
  /** The proxy's own view of a stalled, cut or abandoned transfer (VM-1716: bytes read vs written, queues). */
  view(detail: string): void;
  /** The transfer ended (once; later calls are no-ops). */
  ended(outcome: GitProxyOutcome, reason?: string): void;
}

export class GitProxyTracer {
  private readonly windows = new Map<string, { start: number; lines: number }>();

  constructor(
    private readonly sink: GitProxyTraceSink,
    readonly now: () => number = Date.now,
  ) {}

  /** A line for `runId`'s repo, unless that run and repo used up its lines in this window. */
  line(runId: string, repo: string, state: GitProxyTraceState, detail: string): void {
    const key = `${runId}\0${repo}`;
    const at = this.now();
    let w = this.windows.get(key);
    if (!w || at - w.start >= TRACE_WINDOW_MS) {
      if (this.windows.size >= MAX_KEYS) {
        for (const [k, v] of this.windows) if (at - v.start >= TRACE_WINDOW_MS) this.windows.delete(k);
        if (this.windows.size >= MAX_KEYS) this.windows.delete(this.windows.keys().next().value!);
      }
      w = { start: at, lines: 0 };
      this.windows.set(key, w);
    }
    w.lines++;
    if (w.lines > TRACE_MAX_LINES + 1) return;
    try {
      if (w.lines === TRACE_MAX_LINES + 1) {
        const left = Math.ceil((TRACE_WINDOW_MS - (at - w.start)) / 60_000);
        this.sink(
          runId,
          'info',
          `git proxy ${repo}: more lines left out for ${left} min (${TRACE_MAX_LINES} per 10 min)`,
        );
      } else this.sink(runId, state, `git proxy ${repo}: ${detail}`);
    } catch {
      // The trace never fails a git request.
    }
  }

  /** The ref advertisement (`GET …/info/refs`) was answered: upstream `status` (or `error`) after `ms`. */
  refs(
    runId: string,
    repo: string,
    service: GitProxyService,
    node: boolean,
    status: number | undefined,
    ms: number,
    error?: string,
  ): void {
    const who = node ? 'node ' : '';
    if (error || status === undefined) {
      this.line(runId, repo, 'warn', `${who}${service} ref listing failed after ${secs(ms)}: ${error ?? 'no answer'}`);
    } else {
      this.line(
        runId,
        repo,
        status === 200 ? 'info' : 'warn',
        `${who}${service} ref listing served: HTTP ${status} in ${secs(ms)}`,
      );
    }
  }

  /** A ref advertisement refused before it went upstream (the proxy is busy). */
  refsRefused(runId: string, repo: string, service: GitProxyService, node: boolean, reason: string): void {
    this.line(runId, repo, 'warn', `${node ? 'node ' : ''}${service} ref listing refused: ${reason}`);
  }

  /** Follows one pack transfer from its request to its end. */
  op(runId: string, repo: string, service: GitProxyService, node: boolean): GitProxyOpTrace {
    const t0 = this.now();
    const name = `${node ? 'node ' : ''}${service}`;
    let queuedAt: number | undefined;
    let admittedAt = t0;
    let down = 0;
    let up = 0;
    let status: number | undefined;
    let done = false;
    const line = (state: GitProxyTraceState, detail: string) => this.line(runId, repo, state, detail);
    return {
      queued: (position, active) => {
        queuedAt = this.now();
        line('info', `${name} queued: position ${position}, ${active} running`);
      },
      admitted: () => {
        admittedAt = this.now();
        if (queuedAt !== undefined) line('info', `${name} admitted after waiting ${secs(admittedAt - queuedAt)}`);
      },
      refused: (reason) => {
        done = true;
        line('warn', `${name} refused after ${secs(this.now() - t0)}: ${reason}`);
      },
      gone: () => {
        done = true;
        line('warn', `${name} given up by the client while waiting ${secs(this.now() - t0)} for a slot`);
      },
      upstream: (s, error) => {
        status = s;
        if (error) line('warn', `${name} upstream error: ${error}`);
      },
      bytes: (direction, n) => {
        if (direction === 'down') down += n;
        else up += n;
      },
      view: (detail) => line('warn', `${name} ${detail}`),
      ended: (outcome, reason) => {
        if (done) return;
        done = true;
        const what =
          outcome === 'ok'
            ? 'ok'
            : outcome === 'gone'
              ? 'client gone'
              : outcome === 'timeout'
                ? 'timed out (git.proxy_op_timeout_min)'
                : `error${reason ? ` (${reason})` : ''}`;
        const http = status !== undefined && status !== 200 ? `, HTTP ${status}` : '';
        line(
          outcome === 'ok' && (status === undefined || status === 200) ? 'info' : 'warn',
          `${name} ended: ${what}${http} after ${secs(this.now() - admittedAt)}, ${size(down)} down, ${size(up)} up`,
        );
      },
    };
  }
}
