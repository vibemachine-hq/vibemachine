import { z } from 'zod';
import { Timestamp } from './common.js';
import { NODE_HISTORY_RESOLUTIONS } from './node-resource-history-rules.js';
import { named } from './registry.js';

/**
 * Database statistics (task VM-1135, part 1 of VM-1065, SPEC §15 "Database statistics"): what the master's SQLite file
 * looks like and how it grows — file and WAL size, pages, the biggest tables, and the tables that grow without bound
 * with the retention setting that bounds each. Sampled every minute into `1m` / `15m` buckets (the retention of the
 * node and master history); table sizes every 15 minutes. Readable by the owner and both controllers, no SQL.
 */
export const DB_STATS_RANGES = ['24h', '7d', '30d'] as const;
export type DbStatsRange = (typeof DB_STATS_RANGES)[number];

export const DbStatsQuery = named(
  'DbStatsQuery',
  z.object({
    /** History range (default `24h`: 1-minute buckets; `7d`/`30d`: 15-minute buckets). */
    range: z.enum(DB_STATS_RANGES).optional(),
  }),
);
export type DbStatsQuery = z.input<typeof DbStatsQuery>;

export const DbTableStats = named(
  'DbTableStats',
  z.object({
    name: z.string(),
    rows: z.number().int().nonnegative(),
    /** Bytes of the table and its indexes (dbstat); null when the SQLite build has no dbstat. */
    bytes: z.number().int().nonnegative().nullable(),
    /** Growth per day over the history range (from the table samples); null = not enough history yet. */
    rows_per_day: z.number().nullable(),
    bytes_per_day: z.number().nullable(),
  }),
);
export type DbTableStats = z.infer<typeof DbTableStats>;

export const DbUnboundedTable = named(
  'DbUnboundedTable',
  DbTableStats.extend({
    /** What it holds (`activity log`, `usage per minute`). */
    label: z.string(),
    /** The config key that bounds it (`history.retention_days`); null = no setting. */
    setting: z.string().nullable(),
    /** The retention in effect, in words (`none`, `task 90 days; others kept`, `1m buckets 24 h, 15m 30 days`). */
    retention: z.string(),
    /** false = nothing removes its rows (it grows with use). */
    bounded: z.boolean(),
  }),
);
export type DbUnboundedTable = z.infer<typeof DbUnboundedTable>;

/**
 * Query timing of a bucket (task VM-1136): write transactions (an outermost transaction, or a writing statement outside
 * one — SQLite holds the write lock for all of it, so `write_max_ms` is the longest writer lock hold), reads, and the
 * statements that failed with SQLITE_BUSY/SQLITE_LOCKED after SQLite's busy wait. null = not timed.
 */
const DbTimingFields = z.object({
  write_count: z.number().int().nullable(),
  write_p50_ms: z.number().nullable(),
  write_p95_ms: z.number().nullable(),
  write_max_ms: z.number().nullable(),
  read_count: z.number().int().nullable(),
  read_p95_ms: z.number().nullable(),
  lock_failures: z.number().int().nullable(),
});

export const DbTiming = named('DbTiming', DbTimingFields);
export type DbTiming = z.infer<typeof DbTiming>;

/** One normalized statement (literals → `?`) since the start or the last reset. */
export const DbQueryStats = named(
  'DbQueryStats',
  z.object({
    sql: z.string(),
    kind: z.enum(['read', 'write']),
    count: z.number().int(),
    total_ms: z.number(),
    mean_ms: z.number(),
    p95_ms: z.number().nullable(),
    max_ms: z.number(),
  }),
);
export type DbQueryStats = z.infer<typeof DbQueryStats>;

export const DbQueriesReset = named('DbQueriesReset', z.object({ since: Timestamp }));
export type DbQueriesReset = z.infer<typeof DbQueriesReset>;

/** One bucket: the last values sampled in it (`wal_max_bytes` the highest WAL seen). */
export const DbStatsSample = named(
  'DbStatsSample',
  z.object({
    at: Timestamp,
    samples: z.number().int(),
    file_bytes: z.number().int(),
    wal_bytes: z.number().int(),
    wal_max_bytes: z.number().int(),
    page_count: z.number().int(),
    freelist_pages: z.number().int(),
    ...DbTimingFields.shape,
  }),
);
export type DbStatsSample = z.infer<typeof DbStatsSample>;

export const DbStats = named(
  'DbStats',
  z.object({
    at: Timestamp,
    /** The database file's name (not its path); `:memory:` for an in-memory database. */
    file: z.string(),
    file_bytes: z.number().int(),
    /** Size of the `-wal` file; 0 without one. */
    wal_bytes: z.number().int(),
    journal_mode: z.string(),
    page_size: z.number().int(),
    page_count: z.number().int(),
    /** Unused pages inside the file (VACUUM would give them back). */
    freelist_pages: z.number().int(),
    /** How table sizes were measured: `dbstat` (bytes and rows) or `rows` (rows only). */
    sizes_from: z.enum(['dbstat', 'rows']),
    /** When the table sizes below were measured (every 15 minutes). */
    tables_at: Timestamp.nullable(),
    table_count: z.number().int(),
    /** The 20 biggest tables (by bytes, else rows). */
    tables: z.array(DbTableStats),
    /** Tables that grow with use, with the retention that bounds each. */
    unbounded: z.array(DbUnboundedTable),
    /** File growth per day over the range; null = not enough history yet. */
    file_bytes_per_day: z.number().nullable(),
    /** What collecting costs on the master's event loop, ms: the last minute sample and the last table measurement. */
    cost_ms: z.object({ sample: z.number().nullable(), tables: z.number().nullable() }),
    /** The last full minute of query timing; null when timing is off or no minute has passed yet. */
    timing: DbTiming.nullable(),
    /** The 10 statements with the most total time since `since` (start or reset); null when timing is off. */
    queries: z.object({ since: Timestamp, statements: z.number().int(), top: z.array(DbQueryStats) }).nullable(),
    history: z.object({
      range: z.enum(DB_STATS_RANGES),
      by: z.enum(NODE_HISTORY_RESOLUTIONS),
      step_s: z.number().int(),
      since: Timestamp,
      samples: z.array(DbStatsSample),
    }),
  }),
);
export type DbStats = z.infer<typeof DbStats>;
