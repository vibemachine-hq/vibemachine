/**
 * Database query timing (task VM-1136, part 2 of VM-1065; SPEC §15 "Database statistics"). The master's one
 * better-sqlite3 connection is wrapped once at open (`instrument`): every statement's `run`/`get`/`all`/`iterate` and
 * every outermost transaction is timed with `performance.now()` into fixed log-scale histograms (no allocation per
 * call), so the statistics show per minute the write transactions' p50/p95/max (the longest writer lock hold: SQLite
 * holds the write lock for a whole write transaction), the reads' p95 and the lock failures, and per normalized
 * statement (literals → `?`) its count, total, p95 and max since the start or the last reset.
 *
 * What counts as a write transaction: an outermost `transaction()` (drizzle's and the repositories'), or a writing
 * statement outside one (SQLite's autocommit). SQLite waits for a busy lock inside its own busy handler
 * (`busy_timeout` 5 s) — those waits are not visible apart from the time they add; what is counted are the statements
 * that still failed with SQLITE_BUSY/SQLITE_LOCKED. `VIBEM_DB_TIMING=0` turns the wrapping off.
 */
import { performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';

/** Histogram buckets: bucket i holds durations up to `BASE_MS * RATIO^i` (the last also everything above). */
const BUCKETS = 64;
const BASE_MS = 0.005;
const RATIO = 1.25;
const LOG_RATIO = Math.log(RATIO);
/** Distinct normalized statements tracked; more are counted under one `(other statements)` entry. */
export const QUERY_STATS_MAX = 1000;
/** Normalized SQL longer than this is cut. */
const SQL_MAX = 500;
const OTHER = '(other statements)';

function bucketOf(ms: number): number {
  if (!(ms > BASE_MS)) return 0;
  return Math.min(BUCKETS - 1, Math.ceil(Math.log(ms / BASE_MS) / LOG_RATIO));
}

/** A fixed log-scale histogram of durations (ms): quantiles within 25 %, max exact. */
export class DurationHistogram {
  readonly counts = new Uint32Array(BUCKETS);
  count = 0;
  total = 0;
  max = 0;

  add(ms: number): void {
    this.counts[bucketOf(ms)]!++;
    this.count++;
    this.total += ms;
    if (ms > this.max) this.max = ms;
  }

  merge(other: DurationHistogram): void {
    for (let i = 0; i < BUCKETS; i++) this.counts[i]! += other.counts[i]!;
    this.count += other.count;
    this.total += other.total;
    if (other.max > this.max) this.max = other.max;
  }

  /** The q-quantile (0–1): the upper bound of its bucket, never above the max; null when empty. */
  quantile(q: number): number | null {
    if (this.count === 0) return null;
    const rank = Math.max(1, Math.ceil(q * this.count));
    let seen = 0;
    for (let i = 0; i < BUCKETS; i++) {
      seen += this.counts[i]!;
      if (seen >= rank) return round(i === BUCKETS - 1 ? this.max : Math.min(BASE_MS * RATIO ** i, this.max));
    }
    return round(this.max);
  }
}

const round = (ms: number) => Math.round(ms * 1000) / 1000;

/** Literals → `?`, `IN (?, ?, ?)` lists → `(?…)`, whitespace collapsed, cut at {@link SQL_MAX}. */
export function normalizeSql(sql: string): string {
  const out = sql
    .replace(/\bx'[0-9a-f]*'/gi, '?')
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/(?<![\w"`$])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, '?')
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, '(?…)')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > SQL_MAX ? `${out.slice(0, SQL_MAX)}…` : out;
}

export interface QueryStat {
  sql: string;
  kind: 'read' | 'write';
  hist: DurationHistogram;
}

/** One minute (or a 15-minute merge of them) of timing. */
export interface TimingWindow {
  write: DurationHistogram;
  read: DurationHistogram;
  lock_failures: number;
}

export const newWindow = (): TimingWindow => ({
  write: new DurationHistogram(),
  read: new DurationHistogram(),
  lock_failures: 0,
});

export function mergeWindow(into: TimingWindow, from: TimingWindow): void {
  into.write.merge(from.write);
  into.read.merge(from.read);
  into.lock_failures += from.lock_failures;
}

const isLockError = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
};

type AnyFn = (...args: unknown[]) => unknown;

export class QueryTiming {
  private window = newWindow();
  private queries = new Map<string, QueryStat>();
  /** Normalized SQL per source text (drizzle prepares a statement per call): bounded, cleared when full. */
  private normalized = new Map<string, string>();
  private resetAt: number;
  /** Outermost transaction running (its statements are not autocommit writes). */
  private depth = 0;

  constructor(private readonly now: () => number = Date.now) {
    this.resetAt = now();
  }

  /** Wraps `prepare` and `transaction` of the connection (once; statements prepared before are not timed). */
  instrument(sqlite: Database.Database): void {
    const marked = sqlite as Database.Database & { __vibemTimed?: boolean };
    if (marked.__vibemTimed) return;
    marked.__vibemTimed = true;
    const prepare = sqlite.prepare.bind(sqlite) as AnyFn;
    const transaction = sqlite.transaction.bind(sqlite) as AnyFn;
    (sqlite as unknown as { prepare: AnyFn }).prepare = (source: unknown) => {
      const stmt = prepare(source) as Database.Statement;
      this.wrapStatement(stmt, String(source));
      return stmt;
    };
    (sqlite as unknown as { transaction: AnyFn }).transaction = (fn: unknown) => {
      const tx = transaction(fn) as AnyFn & Record<'deferred' | 'immediate' | 'exclusive', AnyFn>;
      const wrapped = this.timedTransaction(tx, undefined) as AnyFn & Record<string, AnyFn>;
      for (const v of ['deferred', 'immediate', 'exclusive'] as const) wrapped[v] = this.timedTransaction(tx[v], tx);
      return wrapped;
    };
  }

  private statFor(source: string, kind: 'read' | 'write'): QueryStat {
    let sql = this.normalized.get(source);
    if (sql === undefined) {
      sql = normalizeSql(source);
      if (this.normalized.size >= 4 * QUERY_STATS_MAX) this.normalized.clear();
      this.normalized.set(source, sql);
    }
    const key = `${kind}:${sql}`;
    let stat = this.queries.get(key);
    if (!stat) {
      if (this.queries.size >= QUERY_STATS_MAX) {
        const other = `${kind}:${OTHER}`;
        stat = this.queries.get(other) ?? { sql: OTHER, kind, hist: new DurationHistogram() };
        this.queries.set(other, stat);
        return stat;
      }
      stat = { sql, kind, hist: new DurationHistogram() };
      this.queries.set(key, stat);
    }
    return stat;
  }

  private wrapStatement(stmt: Database.Statement, source: string): void {
    // `readonly`, not `reader`: an INSERT/UPDATE … RETURNING returns rows but writes.
    const kind = stmt.readonly ? 'read' : 'write';
    // The stat is looked up per call: a reset replaces the map.
    const target = stmt as unknown as Record<'run' | 'get' | 'all' | 'iterate', AnyFn>;
    for (const method of ['run', 'get', 'all', 'iterate'] as const) {
      const original = target[method];
      if (typeof original !== 'function') continue;
      // `raw()`/`pluck()`/`expand()` return the statement itself, so the wrapped methods stay in place.
      target[method] = (...args: unknown[]) => {
        const t0 = performance.now();
        try {
          return original.apply(stmt, args);
        } catch (err) {
          if (isLockError(err)) this.window.lock_failures++;
          throw err;
        } finally {
          const ms = performance.now() - t0;
          this.statFor(source, kind).hist.add(ms);
          if (kind === 'read') this.window.read.add(ms);
          else if (this.depth === 0) this.window.write.add(ms);
        }
      };
    }
  }

  /** `owner` = the native transaction function, the `this` its variants are normally called with. */
  private timedTransaction(fn: AnyFn, owner: unknown): AnyFn {
    return (...args: unknown[]) => {
      if (this.depth > 0) return fn.apply(owner, args);
      this.depth++;
      const t0 = performance.now();
      try {
        return fn.apply(owner, args);
      } catch (err) {
        if (isLockError(err)) this.window.lock_failures++;
        throw err;
      } finally {
        this.depth--;
        this.window.write.add(performance.now() - t0);
      }
    };
  }

  /** The timing since the last call (one minute of samples), and a fresh window. */
  takeWindow(): TimingWindow {
    const w = this.window;
    this.window = newWindow();
    return w;
  }

  /** The `limit` statements with the most total time since {@link since}. */
  top(limit = 10): { since: string; statements: number; top: QueryStat[] } {
    const all = [...this.queries.values()];
    all.sort((a, b) => b.hist.total - a.hist.total);
    return { since: new Date(this.resetAt).toISOString(), statements: all.length, top: all.slice(0, limit) };
  }

  /** Forgets the per-statement numbers (`POST /system/db/queries/reset`). */
  reset(): string {
    this.queries = new Map();
    this.resetAt = this.now();
    return new Date(this.resetAt).toISOString();
  }
}
