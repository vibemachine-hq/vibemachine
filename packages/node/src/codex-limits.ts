/**
 * Codex account limits (task 540): `codex exec --json` prints no rate limits, but the CLI writes them into the
 * session's rollout file under `CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl` (`token_count` events
 * with `rate_limits.primary|secondary {used_percent, window_minutes, resets_at}`). After a Codex process ends the node
 * reads the newest report of that thread and sends it as a `rate_windows` event, so the master stores the account-wide
 * windows like Claude's.
 *
 * While the process runs (VM-1984) {@link CodexRolloutTail} follows the same file: a turn can run for hours (one
 * `codex exec` turn of a dev run) and `--json` reports usage only at `turn.completed` — a turn that ends on the usage
 * limit (`turn.failed`) reports none. The tail sends each model call's `token_count` as `usage_live` and the newest
 * windows as `rate_windows`, so the account's bars and the run's usage move while it works.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { codexUsage } from '@vibem/agent-adapters';
import type { AgentEvent } from '@vibem/shared';

type RateWindows = Extract<AgentEvent, { kind: 'rate_windows' }>;
type UsageLive = Extract<AgentEvent, { kind: 'usage_live' }>;

/** Most bytes read from the end of a rollout (the newest `token_count` is near the end). */
const TAIL_BYTES = 256 * 1024;

/** The rollout file of `threadId` under `codexHome/sessions` (newest day first), or null. */
export async function findRollout(codexHome: string, threadId: string): Promise<string | null> {
  const root = join(codexHome, 'sessions');
  const desc = async (dir: string) =>
    (await readdir(dir).catch(() => [] as string[]))
      .filter((n) => !n.startsWith('.'))
      .sort()
      .reverse();
  for (const y of await desc(root)) {
    for (const m of await desc(join(root, y))) {
      for (const d of await desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        const hit = (await desc(dir)).find((f) => f.startsWith('rollout-') && f.endsWith(`${threadId}.jsonl`));
        if (hit) return join(dir, hit);
      }
    }
  }
  return null;
}

/** The newest `rate_limits` object in rollout text (any nesting), else null. */
export function lastRateLimits(text: string): Record<string, unknown> | null {
  return lastRateReport(text)?.limits ?? null;
}

/** {@link lastRateLimits} with the time of its rollout line (the snapshot's time, VM-2031), when the line has one. */
function lastRateReport(text: string): { limits: Record<string, unknown>; at: string | undefined } | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits"')) continue;
    try {
      const o: unknown = JSON.parse(line);
      const found = findKey(o, 'rate_limits');
      if (found && typeof found === 'object') return { limits: found as Record<string, unknown>, at: lineTime(o) };
    } catch {
      // a cut first line of the tail, or a partial last line
    }
  }
  return null;
}

/** A rollout line's `timestamp` as an ISO time, or undefined. */
function lineTime(o: unknown): string | undefined {
  const ts = (o as { timestamp?: unknown } | null)?.timestamp;
  if (typeof ts !== 'string') return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The windows with the snapshot's time (`observedAt`, VM-2031) when known. */
function stamped(w: RateWindows | null, at: string | undefined): RateWindows | null {
  return w && at ? { ...w, observedAt: at } : w;
}

function findKey(v: unknown, key: string): unknown {
  if (!v || typeof v !== 'object') return undefined;
  if (key in v && (v as Record<string, unknown>)[key]) return (v as Record<string, unknown>)[key];
  for (const child of Object.values(v)) {
    const hit = findKey(child, key);
    if (hit) return hit;
  }
  return undefined;
}

/** `rate_limits` → a `rate_windows` event (`primary`/`secondary`, used percent → 0–1); null without windows. */
export function rateWindowsOf(limits: Record<string, unknown>): RateWindows | null {
  const windows: RateWindows['windows'] = [];
  for (const name of ['primary', 'secondary']) {
    const w = limits[name] as Record<string, unknown> | null | undefined;
    if (!w || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) continue;
    windows.push({
      name,
      utilization: Math.max(0, w.used_percent / 100),
      ...(typeof w.resets_at === 'number' ? { resetsAt: new Date(w.resets_at * 1000).toISOString() } : {}),
      ...(typeof w.window_minutes === 'number' ? { windowMinutes: Math.round(w.window_minutes) } : {}),
    });
  }
  return windows.length ? { kind: 'rate_windows', windows } : null;
}

/** The thread's newest windows from its rollout, or null (no file, no report). Never throws. */
export async function codexRateWindows(codexHome: string, threadId: string): Promise<RateWindows | null> {
  try {
    const file = await findRollout(codexHome, threadId);
    if (!file) return null;
    const size = (await stat(file)).size;
    const fh = await open(file, 'r');
    try {
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const report = lastRateReport(buf.toString('utf8'));
      return report ? stamped(rateWindowsOf(report.limits), report.at) : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Most bytes one {@link CodexRolloutTail.poll} reads (a long pause catches up over several polls). */
const POLL_MAX_BYTES = 4 * 1024 * 1024;
/** A rollout line longer than this is skipped unread (compaction items carry the whole history). */
const MAX_LINE_BYTES = 1024 * 1024;

export interface CodexRolloutTailOptions {
  /** Sends what a poll found; polls are serialized, so events go out in file order. */
  emit: (events: AgentEvent[]) => Promise<void>;
  /** Unchanged windows are sent again after this long (default 5 min), so `updated_at` says they are current. */
  resendMs?: number;
  now?: () => number;
  /**
   * Start at the file's current end (a resumed thread, VM-1984): its earlier calls were counted by their turns already.
   * Default true: the tail is made when the session id is known, the file of a new thread is empty or nearly so.
   */
  fromEnd?: boolean;
}

/**
 * Follows a Codex thread's rollout while its process runs (VM-1984): new `token_count` lines become `usage_live` (one
 * per model call, `last_token_usage`; a repeated report of the same totals is skipped) and the newest `rate_limits`
 * a `rate_windows` event when it changed or {@link CodexRolloutTailOptions.resendMs} passed. Between a turn's result
 * and the next `turn.started` ({@link settle} / {@link turnStarted}) lines are read for windows only: the turn's exact
 * usage replaced its live figures, a late line must not add them again. Never throws.
 */
export class CodexRolloutTail {
  private file: string | null = null;
  private offset = 0;
  private rest = '';
  private skipping = false;
  private lastTotal = -1;
  private sentKey = '';
  private sentAt = 0;
  private pending: RateWindows | null = null;
  private counting = true;
  private chain: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    private readonly codexHome: string,
    private readonly threadId: string,
    private readonly opts: CodexRolloutTailOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** Reads what the CLI wrote since the last poll and emits it. */
  poll(): Promise<void> {
    return this.serial(() => this.read(this.counting));
  }

  /**
   * The turn's exact usage arrived (`turn.completed`): what the file holds up to now is consumed without usage, and no
   * usage is counted until {@link turnStarted}; windows still go out.
   */
  settle(): Promise<void> {
    return this.serial(async () => {
      await this.read(false);
      this.counting = false;
    });
  }

  /** A new turn started (`turn.started`): its model calls count again. */
  turnStarted(): void {
    void this.serial(async () => {
      await this.read(false);
      this.counting = true;
    });
  }

  /** The process ended: the rest of the file, and the newest windows even when unchanged. */
  finish(): Promise<void> {
    return this.serial(async () => {
      await this.read(this.counting, true);
    });
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn).catch(() => undefined);
    this.chain = next;
    return next;
  }

  private async read(count: boolean, force = false): Promise<void> {
    const events: AgentEvent[] = [];
    if (!this.file) {
      this.file = await findRollout(this.codexHome, this.threadId).catch(() => null);
      if (this.file && this.opts.fromEnd) this.offset = (await stat(this.file).catch(() => null))?.size ?? 0;
    }
    if (this.file) {
      const size = (await stat(this.file).catch(() => null))?.size ?? 0;
      if (size < this.offset) {
        // Rewritten (never by codex today): start over, counting nothing already seen.
        this.offset = 0;
        this.rest = '';
      }
      if (size > this.offset) {
        const len = Math.min(size - this.offset, POLL_MAX_BYTES);
        const buf = Buffer.alloc(len);
        const fh = await open(this.file, 'r');
        try {
          await fh.read(buf, 0, len, this.offset);
        } finally {
          await fh.close();
        }
        this.offset += len;
        this.lines(buf.toString('utf8'), count, events);
      }
    }
    const w = this.pending;
    if (w) {
      const key = JSON.stringify(w.windows);
      const due = force || key !== this.sentKey || this.now() - this.sentAt >= (this.opts.resendMs ?? 5 * 60_000);
      if (due) {
        events.push(w);
        this.sentKey = key;
        this.sentAt = this.now();
      }
    }
    if (events.length) await this.opts.emit(events);
  }

  private lines(text: string, count: boolean, events: AgentEvent[]): void {
    // A huge line (a compaction's whole history) is dropped as it streams by; a token_count line is small.
    let chunk = this.rest + text;
    this.rest = '';
    if (this.skipping) {
      const nl = chunk.indexOf('\n');
      if (nl < 0) return;
      chunk = chunk.slice(nl + 1);
      this.skipping = false;
    }
    const parts = chunk.split('\n');
    const last = parts.pop() ?? '';
    if (last.length > MAX_LINE_BYTES) this.skipping = true;
    else this.rest = last;
    for (const line of parts) {
      if (!line.includes('"token_count"') && !line.includes('"rate_limits"')) continue;
      let o: unknown;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const limits = findKey(o, 'rate_limits');
      if (limits && typeof limits === 'object') {
        // The line's time goes along (VM-2031): a re-sent unchanged report is as old as its line, not as the poll.
        const w = stamped(rateWindowsOf(limits as Record<string, unknown>), lineTime(o));
        if (w) this.pending = w;
      }
      const info = findKey(o, 'info') as Record<string, unknown> | undefined;
      const total = num((info?.total_token_usage as Record<string, unknown> | undefined)?.total_tokens);
      const call = info?.last_token_usage as Record<string, unknown> | undefined;
      if (!call || total === null || total <= this.lastTotal) continue;
      this.lastTotal = total;
      if (!count) continue;
      const ev: UsageLive = {
        kind: 'usage_live',
        model: '',
        id: `codex-${total}`,
        stream: '',
        usage: codexUsage(call),
      };
      events.push(ev);
    }
  }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
