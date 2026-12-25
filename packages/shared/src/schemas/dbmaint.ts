/**
 * Database maintenance (task VM-461, part of the danger mode epic VM-457; SPEC §15 "Database maintenance"): a
 * consistent copy of the master's database before every repair, guarded repairs instead of raw SQLite edits, a secret
 * scan that reports where token-shaped values are (never the values), an integrity check and single SQL statements
 * (read-only, or writes after a dry run and the owner's confirmation). Owner only; danger mode opens it to the global
 * controller.
 */
import { z } from 'zod';
import { NodeStatus } from './node.js';
import { named } from './registry.js';

/** One database copy (`<db file>.bak-<UTC stamp>` in the backups directory). */
export const DbBackup = named(
  'DbBackup',
  z.object({
    name: z.string(),
    path: z.string(),
    bytes: z.number().int(),
    created_at: z.string(),
  }),
);
export type DbBackup = z.infer<typeof DbBackup>;

export const DbBackupList = named(
  'DbBackupList',
  z.object({ dir: z.string(), keep: z.number().int(), items: z.array(DbBackup) }),
);
export type DbBackupList = z.infer<typeof DbBackupList>;

export const DbBackupRequest = named('DbBackupRequest', z.object({ reason: z.string().trim().max(200).optional() }));
export type DbBackupRequest = z.input<typeof DbBackupRequest>;

export const DbIntegrity = named(
  'DbIntegrity',
  z.object({
    ok: z.boolean(),
    /** `PRAGMA integrity_check` lines other than `ok` (at most 100). */
    integrity: z.array(z.string()),
    /** `PRAGMA foreign_key_check` violations (at most 100). */
    foreign_keys: z.array(z.object({ table: z.string(), rowid: z.number().nullable(), parent: z.string() })),
  }),
);
export type DbIntegrity = z.infer<typeof DbIntegrity>;

export const DbMigrations = named(
  'DbMigrations',
  z.object({
    migrations: z.array(
      z.object({ tag: z.string(), when: z.number(), applied: z.boolean(), out_of_order: z.boolean() }),
    ),
    pending: z.array(z.string()),
    /** Applied rows no journal entry matches: a newer version ran on this database. */
    unknown: z.number().int(),
  }),
);
export type DbMigrations = z.infer<typeof DbMigrations>;

/** A repair's result: what changed and the copy taken first. */
export const DbRepairResult = named(
  'DbRepairResult',
  z.object({ ok: z.literal(true), what: z.string(), backup: DbBackup, applied: z.array(z.string()).optional() }),
);
export type DbRepairResult = z.infer<typeof DbRepairResult>;

export const DbNodeStatusRequest = named(
  'DbNodeStatusRequest',
  z.object({ status: NodeStatus, reason: z.string().trim().min(3).max(500) }),
);
export type DbNodeStatusRequest = z.input<typeof DbNodeStatusRequest>;

export const DbSecretScan = named(
  'DbSecretScan',
  z.object({
    tables: z.number().int(),
    values: z.number().int(),
    /** Columns holding token-shaped values: counts only, never the values. */
    findings: z.array(
      z.object({
        table: z.string(),
        column: z.string(),
        rows: z.number().int(),
        /** A table that stores credentials by design (owner-only values, the encrypted vault, token hashes). */
        expected: z.boolean(),
      }),
    ),
  }),
);
export type DbSecretScan = z.infer<typeof DbSecretScan>;

/** The last run of a maintenance action since the master started: its result, or why it failed. */
const lastRun = <T extends z.ZodType>(result: T) =>
  z
    .object({
      at: z.string().describe('when it ended'),
      ms: z.number().int().describe('how long it took'),
      error: z.string().nullable(),
      result: result.nullable(),
    })
    .nullable();

/**
 * What each maintenance action last did (task VM-2835), kept in the master's memory: a page that was reloaded while one
 * ran shows how it ended. Null = not run since the master started.
 */
export const DbMaintenanceLast = named(
  'DbMaintenanceLast',
  z.object({
    integrity: lastRun(DbIntegrity),
    backup: lastRun(DbBackup),
    migrations: lastRun(DbRepairResult),
    node_status: lastRun(DbRepairResult),
    scan: lastRun(DbSecretScan),
  }),
);
export type DbMaintenanceLast = z.infer<typeof DbMaintenanceLast>;

export const DbSqlRequest = named(
  'DbSqlRequest',
  z.object({
    /** One statement. */
    statement: z.string().trim().min(1).max(10_000),
    /** true (default): refused unless the statement only reads. */
    read_only: z.boolean().default(true),
    /** A write run in a transaction that is rolled back: how many rows it would change. */
    dry_run: z.boolean().default(false),
    /** Rows returned at most (reads; default 200). */
    limit: z.number().int().min(1).max(1000).optional(),
  }),
);
export type DbSqlRequest = z.input<typeof DbSqlRequest>;

export const DbSqlResult = named(
  'DbSqlResult',
  z.object({
    read_only: z.boolean(),
    dry_run: z.boolean(),
    /** Reads: column names and rows (strings with secrets redacted). */
    columns: z.array(z.string()),
    rows: z.array(z.array(z.unknown())),
    truncated: z.boolean(),
    /** Reads: names of the columns that hold or may hold a secret; their values read `[hidden]` (VM-2842). */
    hidden: z.array(z.string()).optional(),
    /** Writes: rows changed (or that would change, dry run), with those deleted through foreign keys (VM-2466). */
    changes: z.number().int(),
    /** Writes: rows deleted per table, by the statement and through foreign keys. */
    removed: z.array(z.object({ table: z.string(), rows: z.number().int() })).optional(),
    /** Writes: tables whose references to deleted rows were set to null (rows not in `changes`). */
    cleared: z.array(z.string()).optional(),
    /** Writes (not dry run): the copy taken first. */
    backup: DbBackup.nullable(),
  }),
);
export type DbSqlResult = z.infer<typeof DbSqlResult>;
