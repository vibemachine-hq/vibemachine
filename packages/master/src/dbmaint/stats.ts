/**
 * Database statistics (task VM-1135, part 1 of VM-1065; SPEC §15 "Database statistics"): what the master's SQLite
 * file looks like and how it grows, so a move to another database is decided on numbers.
 * - Every minute: file and WAL size, page count, free pages (stat calls and three pragmas, well under a millisecond)
 *   into the `1m` and `15m` buckets of `db_samples`, pruned by the `gc` job like the master history.
 * - Every 15 minutes (and at the first sample): rows per table and, when SQLite has `dbstat`, bytes per table with its
 *   indexes — a full page walk, so not more often; its cost is measured and reported (`cost_ms`).
 * - The tables that grow with use are listed with the setting that bounds each, or `none`.
 * Read-only: no SQL from the caller, no values from any table.
 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  NODE_HISTORY_KEEP_MS,
  NODE_HISTORY_RESOLUTIONS,
  NODE_HISTORY_STEP_MS,
  type Config,
  type DbStats,
  type DbQueryStats,
  type DbStatsRange,
  type DbTableStats,
  type DbTiming,
  type DbUnboundedTable,
  type NodeHistoryResolution,
} from '@vibem/shared';
import type Database from 'better-sqlite3';
import type { DbSampleInput, DbSampleRepository } from '../db/repositories/db-samples.js';
import { bucketStart } from '../nodes/resource-history.js';
import { mergeWindow, newWindow, type QueryTiming, type QueryStat, type TimingWindow } from '../db/timing.js';
import type { DbHealthWatch } from './health.js';

export const DB_STATS_SAMPLE_MS = 60_000;
/** Table sizes are measured this often (a full page walk with dbstat). */
export const DB_TABLES_EVERY_MS = 15 * 60_000;
/** Tables listed by size. */
export const DB_STATS_TOP = 20;
/** Growth per day needs at least this much history. */
const GROWTH_MIN_SPAN_MS = 60 * 60_000;
const DAY_MS = 24 * 3600_000;
const MIB = 1024 * 1024;
const RANGE_MS: Record<DbStatsRange, number> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

const HISTORY_BUCKETS = '1m buckets 24 h, 15m buckets 30 days (gc)';

interface UnboundedSpec {
  table: string;
  label: string;
  setting?: string;
  /** The retention in effect; `bounded: false` = nothing removes rows. */
  retention: (config: Config | undefined) => { text: string; bounded: boolean };
}

const none = (why?: string) => () => ({ text: why ? `none (${why})` : 'none', bounded: false });
const fixed = (text: string) => () => ({ text, bounded: true });

/** The tables that grow with use and what bounds each (SPEC §15 "Database statistics"). */
export const UNBOUNDED_TABLES: readonly UnboundedSpec[] = [
  {
    table: 'events',
    label: 'activity log',
    setting: 'activity.retention_days',
    retention: (config) => {
      if (!config) return { text: 'unknown (config invalid)', bounded: false };
      const days = config.activity.retention_days;
      return days === null ? { text: 'none (keep all)', bounded: false } : { text: `${days} days`, bounded: true };
    },
  },
  {
    table: 'entity_history',
    label: 'entity versions',
    setting: 'history.retention_days',
    retention: (config) => {
      const days = config?.history.retention_days;
      if (!days) return { text: 'unknown (config invalid)', bounded: false };
      const entries = Object.entries(days);
      const kept = entries.filter(([, d]) => d === null).map(([e]) => e);
      const text = [
        ...entries.filter(([, d]) => d !== null).map(([e, d]) => `${e} ${d} days`),
        ...(kept.length ? [`${kept.join(', ')} kept`] : []),
      ].join('; ');
      return { text, bounded: kept.length === 0 };
    },
  },
  { table: 'run_log', label: 'run system logs', retention: none('kept with its run') },
  { table: 'jobs', label: 'master jobs', retention: none() },
  { table: 'job_logs', label: 'job log lines', retention: none('capped per job, kept with the job') },
  { table: 'usage_buckets', label: 'usage per minute', retention: none() },
  { table: 'run_usage', label: 'usage per run and hour', retention: none() },
  { table: 'inbox_items', label: 'inbox items', retention: none() },
  { table: 'task_notes', label: 'task notes', retention: none() },
  { table: 'automation_executions', label: 'automation executions', retention: none() },
  { table: 'pipeline_run_logs', label: 'pipeline step logs', retention: none('kept with the pipeline run') },
  {
    table: 'pipeline_run_replaced',
    label: 'pipeline rollback points',
    retention: none('kept with the pipeline run'),
  },
  { table: 'pipeline_publishes', label: 'published commits', retention: none('kept with the destination repo') },
  { table: 'telegram_messages', label: 'Telegram messages', retention: none() },
  { table: 'node_samples', label: 'node resource history', retention: fixed(HISTORY_BUCKETS) },
  { table: 'master_samples', label: 'master memory history', retention: fixed(HISTORY_BUCKETS) },
  { table: 'db_samples', label: 'database statistics history', retention: fixed(HISTORY_BUCKETS) },
  { table: 'node_log_lines', label: 'node agent logs', retention: fixed('500 lines / 24 h per node') },
  { table: 'idempotency_keys', label: 'idempotency keys', retention: fixed('until each key expires (gc)') },
];

export interface DbFileStats {
  file_bytes: number;
  wal_bytes: number;
  journal_mode: string;
  page_size: number;
  page_count: number;
  freelist_pages: number;
}

export interface DbTableSizes {
  at: string;
  from: 'dbstat' | 'rows';
  /** name → [rows, bytes or null]. */
  tables: Record<string, [number, number | null]>;
}

export interface DbStatsOptions {
  sqlite: Database.Database;
  /** The database file (`:memory:` for an in-memory one). */
  dbPath: string;
  repo: DbSampleRepository;
  /** The resolved global config (retention settings); undefined when invalid. */
  config: () => Config | undefined;
  now?: () => number;
  everyMs?: number;
  tablesEveryMs?: number;
  /** Query timing of the connection (task VM-1136); absent = timing off. */
  timing?: QueryTiming | undefined;
  /** Database health items (task VM-1138): each sample is checked against the global `db_health` thresholds. */
  watch?: DbHealthWatch | undefined;
  /** Test hook: pretend SQLite has no dbstat. */
  noDbstat?: boolean;
  onError?: (err: unknown) => void;
}

const quoteId = (name: string) => `"${name.replace(/"/g, '""')}"`;
const fileSize = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** The bucket values of a timing window. */
export function timingOf(w: TimingWindow): DbTiming {
  return {
    write_count: w.write.count,
    write_p50_ms: w.write.quantile(0.5),
    write_p95_ms: w.write.quantile(0.95),
    write_max_ms: w.write.count ? Math.round(w.write.max * 1000) / 1000 : null,
    read_count: w.read.count,
    read_p95_ms: w.read.quantile(0.95),
    lock_failures: w.lock_failures,
  };
}

const ms3 = (ms: number) => Math.round(ms * 1000) / 1000;

export function queryStatsOf(q: QueryStat): DbQueryStats {
  return {
    sql: q.sql,
    kind: q.kind,
    count: q.hist.count,
    total_ms: ms3(q.hist.total),
    mean_ms: q.hist.count ? ms3(q.hist.total / q.hist.count) : 0,
    p95_ms: q.hist.quantile(0.95),
    max_ms: ms3(q.hist.max),
  };
}

/** Growth per day between two points; null under {@link GROWTH_MIN_SPAN_MS}. */
function perDay(from: { at: number; v: number } | undefined, to: { at: number; v: number } | undefined) {
  if (!from || !to || to.at - from.at < GROWTH_MIN_SPAN_MS) return null;
  return Math.round(((to.v - from.v) * DAY_MS) / (to.at - from.at));
}

export class DbStatsService {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private lastTables: DbTableSizes | undefined;
  private lastTablesMs = 0;
  private costSample: number | null = null;
  private costTables: number | null = null;
  private dbstat: boolean | undefined;
  /** Timing of the bucket being filled, per resolution (a 15m bucket merges its minutes). */
  private readonly buckets = new Map<NodeHistoryResolution, { at: string; window: TimingWindow }>();
  private lastMinute: DbTiming | null = null;

  constructor(private readonly opts: DbStatsOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.opts.everyMs ?? DB_STATS_SAMPLE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** File, WAL and page numbers now. */
  fileStats(): DbFileStats {
    const { sqlite, dbPath } = this.opts;
    const pragma = (name: string) => sqlite.pragma(name, { simple: true }) as number | string;
    const page_size = Number(pragma('page_size'));
    const page_count = Number(pragma('page_count'));
    const memory = dbPath === ':memory:' || dbPath === '';
    return {
      file_bytes: memory ? page_size * page_count : fileSize(dbPath),
      wal_bytes: memory ? 0 : fileSize(`${dbPath}-wal`),
      journal_mode: String(pragma('journal_mode')),
      page_size,
      page_count,
      freelist_pages: Number(pragma('freelist_count')),
    };
  }

  private hasDbstat(): boolean {
    if (this.opts.noDbstat) return false;
    if (this.dbstat === undefined) {
      try {
        this.opts.sqlite.prepare('SELECT 1 FROM dbstat LIMIT 1').get();
        this.dbstat = true;
      } catch {
        this.dbstat = false;
      }
    }
    return this.dbstat;
  }

  /** Rows per table and, with dbstat, bytes of each table and its indexes. */
  measureTables(): DbTableSizes {
    const { sqlite } = this.opts;
    const names = (
      sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    const bytes = new Map<string, number>();
    const dbstat = this.hasDbstat();
    if (dbstat) {
      const rows = sqlite
        .prepare(
          'SELECT m.tbl_name AS name, sum(s.pgsize) AS bytes FROM dbstat AS s JOIN sqlite_schema AS m ON m.name = s.name ' +
            'WHERE s.aggregate = 1 GROUP BY m.tbl_name',
        )
        .all() as { name: string; bytes: number }[];
      for (const r of rows) bytes.set(r.name, r.bytes);
    }
    const tables: Record<string, [number, number | null]> = {};
    for (const name of names) {
      const { n } = sqlite.prepare(`SELECT count(*) AS n FROM ${quoteId(name)}`).get() as { n: number };
      tables[name] = [n, dbstat ? (bytes.get(name) ?? 0) : null];
    }
    return { at: new Date(this.now()).toISOString(), from: dbstat ? 'dbstat' : 'rows', tables };
  }

  /** One sample: file numbers every time, table sizes when due; folded into both resolutions. */
  tick(): void {
    try {
      const ms = this.now();
      const t0 = performance.now();
      const f = this.fileStats();
      this.costSample = Math.round((performance.now() - t0) * 100) / 100;
      const input: DbSampleInput = {
        file_bytes: f.file_bytes,
        wal_bytes: f.wal_bytes,
        page_count: f.page_count,
        freelist_pages: f.freelist_pages,
      };
      if (!this.lastTables || ms - this.lastTablesMs >= (this.opts.tablesEveryMs ?? DB_TABLES_EVERY_MS)) {
        const t1 = performance.now();
        this.lastTables = this.measureTables();
        this.lastTablesMs = ms;
        this.costTables = Math.round((performance.now() - t1) * 100) / 100;
        input.tables = this.lastTables.tables;
      }
      const minute = this.opts.timing?.takeWindow();
      if (minute) this.lastMinute = timingOf(minute);
      for (const by of NODE_HISTORY_RESOLUTIONS) {
        const at = bucketStart(ms, by);
        let timing: DbTiming | undefined;
        if (minute) {
          let b = this.buckets.get(by);
          if (b?.at !== at) {
            b = { at, window: newWindow() };
            this.buckets.set(by, b);
          }
          mergeWindow(b.window, minute);
          timing = timingOf(b.window);
        }
        this.opts.repo.add(by, at, { ...input, timing });
      }
      if (this.opts.watch) this.check(ms, f, minute ? this.lastMinute : null);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  /** One sample against the health thresholds (VM-1138): growth over the last 24 h, the WAL now, the minute's timing. */
  private check(ms: number, f: DbFileStats, minute: DbTiming | null): void {
    const first = this.opts.repo.first('1m', bucketStart(ms - DAY_MS, '1m'));
    const growth = perDay(first ? { at: Date.parse(first.at), v: first.file_bytes } : undefined, {
      at: ms,
      v: f.file_bytes,
    });
    this.opts.watch!.observe(
      {
        growth_mb_per_day: growth === null ? null : growth / MIB,
        wal_mb: f.wal_bytes / MIB,
        write_p95_ms: minute?.write_p95_ms ?? null,
        lock_failures: minute ? minute.lock_failures : null,
      },
      this.opts.config()?.db_health,
    );
  }

  /** The current numbers and the history of `range` (default 24 h). */
  get(range: DbStatsRange = '24h'): DbStats {
    const now = this.now();
    const sinceMs = now - RANGE_MS[range];
    const by: NodeHistoryResolution = range === '24h' ? '1m' : '15m';
    const f = this.fileStats();
    if (!this.lastTables) {
      const t1 = performance.now();
      this.lastTables = this.measureTables();
      this.lastTablesMs = now;
      this.costTables = Math.round((performance.now() - t1) * 100) / 100;
    }
    const current = this.lastTables;
    const samples = this.opts.repo.list(by, bucketStart(sinceMs, by));
    // Table snapshots live in both resolutions; the 15m ones reach back the furthest.
    const snapshots = this.opts.repo.tables('15m', bucketStart(sinceMs, '15m'));
    const first = snapshots[0];
    const currentAt = Date.parse(current.at);
    const growth = (name: string, i: 0 | 1) => {
      const v0 = first?.tables[name]?.[i];
      const v1 = current.tables[name]?.[i];
      if (first === undefined || v0 === undefined || v0 === null || v1 === undefined || v1 === null) return null;
      return perDay({ at: Date.parse(first.at), v: v0 }, { at: currentAt, v: v1 });
    };
    const statsOf = (name: string): DbTableStats => {
      const [rows, bytes] = current.tables[name] ?? [0, null];
      return { name, rows, bytes, rows_per_day: growth(name, 0), bytes_per_day: growth(name, 1) };
    };
    const names = Object.keys(current.tables);
    const tables = names
      .map(statsOf)
      .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || b.rows - a.rows || a.name.localeCompare(b.name))
      .slice(0, DB_STATS_TOP);
    const config = this.opts.config();
    const unbounded: DbUnboundedTable[] = UNBOUNDED_TABLES.filter((u) => u.table in current.tables).map((u) => {
      const r = u.retention(config);
      return {
        ...statsOf(u.table),
        label: u.label,
        setting: u.setting ?? null,
        retention: r.text,
        bounded: r.bounded,
      };
    });
    const oldest = samples[0];
    return {
      at: new Date(now).toISOString(),
      file: this.opts.dbPath === ':memory:' || this.opts.dbPath === '' ? ':memory:' : basename(this.opts.dbPath),
      ...f,
      sizes_from: current.from,
      tables_at: current.at,
      table_count: names.length,
      tables,
      unbounded,
      file_bytes_per_day: perDay(oldest && { at: Date.parse(oldest.at), v: oldest.file_bytes }, {
        at: now,
        v: f.file_bytes,
      }),
      cost_ms: { sample: this.costSample, tables: this.costTables },
      timing: this.opts.timing ? this.lastMinute : null,
      queries: this.queries(),
      history: {
        range,
        by,
        step_s: NODE_HISTORY_STEP_MS[by] / 1000,
        since: new Date(sinceMs).toISOString(),
        samples,
      },
    };
  }

  /** The 10 statements with the most total time since the start or the last reset; null when timing is off. */
  queries(): DbStats['queries'] {
    const t = this.opts.timing?.top(10);
    return t ? { since: t.since, statements: t.statements, top: t.top.map(queryStatsOf) } : null;
  }

  /** Forgets the per-statement numbers; null when timing is off. */
  resetQueries(): string | null {
    return this.opts.timing?.reset() ?? null;
  }

  /** Removes buckets past their resolution's retention; returns how many per resolution. */
  gc(): Record<NodeHistoryResolution, number> {
    const now = this.now();
    const out = {} as Record<NodeHistoryResolution, number>;
    for (const by of NODE_HISTORY_RESOLUTIONS) {
      out[by] = this.opts.repo.purge(by, new Date(now - NODE_HISTORY_KEEP_MS[by]).toISOString());
    }
    return out;
  }
}
