/**
 * Database maintenance (task VM-461, part of the danger mode epic VM-457; SPEC §15 "Database maintenance"). What the
 * planning chat did by opening the SQLite file by hand — uncordon a stuck node, apply a skipped migration, scan for
 * leaked tokens, all after a `VACUUM INTO` copy — as guarded actions of the running master:
 * - every repair (migrations, a node's status, a SQL write) takes a copy first (`<db file>.bak-<stamp>` in the backups
 *   directory, the newest {@link DB_BACKUPS_KEEP} kept) and is audited as `db.maintenance`;
 * - the secret scan reports table, column and row counts, never a value; read results redact secrets;
 * - SQL is one statement of an allowed kind (`./sql-guard.ts`: no PRAGMA settings, ATTACH, VACUUM or transaction
 *   control): reads only unless `read_only: false`; a write can be dry-run (rolled back) and, from a
 *   controller, runs only with the owner's confirmation, whose item shows the statement and the dry run's row count.
 * - what each action last did (result or error) is kept in memory for a page that was reloaded meanwhile (VM-2835).
 * Who may call: the owner, and the global controller in danger mode (routes tagged `database`, never `allow_all`).
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { copyDatabase } from '../db/copy.js';
import { scrubDatabaseCopy } from '../db/scrub.js';
import type {
  DbBackup,
  DbBackupList,
  DbIntegrity,
  DbMaintenanceLast,
  DbMigrations,
  DbRepairResult,
  DbSecretScan,
  DbSqlResult,
  Node,
  NodeStatus,
  Redactor,
} from '@vibem/shared';
import type Database from 'better-sqlite3';
import { migrationReport, runMigrations } from '../db/database.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { classifySql, precheckSql, stripSqlComments } from './sql-guard.js';
import { HIDDEN, hiddenColumns, readsSecrets } from './sql-secrets.js';
import type { EventBus } from '../events/index.js';

/** Database copies kept by maintenance (older ones are pruned after each new copy). */
export const DB_BACKUPS_KEEP = 10;
/** Event of every maintenance action (audit). */
export const DB_MAINTENANCE_EVENT = 'db.maintenance';
/** Rows a read returns by default / at most. */
const SQL_ROWS_DEFAULT = 200;
const LIST_MAX = 100;
/** Cells longer than this are cut in read results. */
const CELL_MAX = 4000;

/**
 * Tables that hold credentials by design: owner-only inbox values, the encrypted vault, token and session hashes,
 * the owner's password hash. The scan marks their findings `expected`; reads of them are refused for controllers.
 */
export const CREDENTIAL_TABLES: ReadonlySet<string> = new Set([
  'inbox_secrets',
  'secrets',
  'api_tokens',
  'provision_tokens',
  'sessions',
  'owner',
]);

export interface DbMaintenanceOptions {
  sqlite: Database.Database;
  /** File name of the database (`vibemachine.db`), the prefix of its copies. */
  dbName: string;
  /** Where copies go; null = none possible (in-memory database): repairs are refused. */
  backupDir: string | null;
  repos: Pick<Repositories, 'nodes'>;
  redactor: Redactor;
  events?: EventBus;
  now?: () => number;
  keep?: number;
  migrationsDir?: string;
}

/** What a write changed: every row, with those that went or changed through foreign keys. */
interface WriteEffect {
  changes: number;
  removed: { table: string; rows: number }[];
  cleared: string[];
}

/** What a database holds, for {@link WriteEffect}: rows per table, and set references per `ON DELETE SET NULL` table. */
interface RowCounts {
  rows: Map<string, number>;
  refs: Map<string, number>;
}

/** `6 rows` and, when rows went or references were cleared, which: `6 rows … (deleted: tasks 5, projects 1)`. */
function effectText(e: WriteEffect, verb: string): string {
  const more = [
    ...(e.removed.length ? [`deleted: ${e.removed.map((r) => `${r.table} ${r.rows}`).join(', ')}`] : []),
    ...(e.cleared.length ? [`references cleared in ${e.cleared.join(', ')}`] : []),
  ];
  return `${e.changes} row${e.changes === 1 ? '' : 's'} ${verb}${more.length ? ` (${more.join('; ')})` : ''}`;
}

const quoteId = (name: string) => `"${name.replace(/"/g, '""')}"`;

export class DbMaintenance {
  private readonly now: () => number;
  private readonly lastRuns: DbMaintenanceLast = {
    integrity: null,
    backup: null,
    migrations: null,
    node_status: null,
    scan: null,
  };

  constructor(private readonly opts: DbMaintenanceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get prefix(): string {
    return `${this.opts.dbName}.bak-`;
  }

  /**
   * What each action last did since the master started. The actions block the master, so this answers once a running one
   * has ended.
   */
  last(): DbMaintenanceLast {
    return { ...this.lastRuns };
  }

  /** Runs an action and keeps how it ended for {@link last}. */
  private remember<K extends keyof DbMaintenanceLast>(
    action: K,
    run: () => NonNullable<NonNullable<DbMaintenanceLast[K]>['result']>,
  ): NonNullable<NonNullable<DbMaintenanceLast[K]>['result']> {
    const started = this.now();
    const keep = (error: string | null, result: unknown) => {
      const ended = this.now();
      const entry = { at: new Date(ended).toISOString(), ms: Math.max(0, ended - started), error, result };
      this.lastRuns[action] = entry as DbMaintenanceLast[K];
    };
    try {
      const result = run();
      keep(null, result);
      return result;
    } catch (err) {
      keep(this.opts.redactor.redactString(err instanceof Error ? err.message : String(err)).slice(0, 500), null);
      throw err;
    }
  }

  /** The copies, newest first. */
  backups(): DbBackupList {
    const dir = this.opts.backupDir;
    const keep = this.opts.keep ?? DB_BACKUPS_KEEP;
    if (!dir || !existsSync(dir)) return { dir: dir ?? '', keep, items: [] };
    const items = readdirSync(dir)
      .filter((f) => f.startsWith(this.prefix))
      .sort()
      .reverse()
      .map((name) => {
        const path = join(dir, name);
        const st = statSync(path);
        return { name, path, bytes: st.size, created_at: st.mtime.toISOString() };
      });
    return { dir, keep, items };
  }

  /** A consistent copy now (`VACUUM INTO`, safe next to running writers), then prunes old copies. */
  backup(actor: string, reason = 'manual'): DbBackup {
    return this.remember('backup', () => this.takeCopy(actor, reason));
  }

  private takeCopy(actor: string, reason: string): DbBackup {
    const dir = this.opts.backupDir;
    if (!dir) throw HttpError.conflict('this master has no database file to copy (in-memory database)');
    const stamp = new Date(this.now())
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.(\d+)Z$/, '$1Z');
    let name = `${this.prefix}${stamp}`;
    for (let n = 2; existsSync(join(dir, name)); n++) name = `${this.prefix}${stamp}-${n}`;
    const path = join(dir, name);
    copyDatabase(this.opts.sqlite, path, scrubDatabaseCopy);
    const { size, mtime } = statSync(path);
    const keep = this.opts.keep ?? DB_BACKUPS_KEEP;
    for (const old of this.backups().items.slice(keep)) rmSync(old.path, { force: true });
    const backup = { name, path, bytes: size, created_at: mtime.toISOString() };
    this.audit(actor, 'backup', `database copied to ${name} (${reason})`, { backup: name, bytes: size, reason });
    return backup;
  }

  integrity(): DbIntegrity {
    return this.remember('integrity', () => this.checkIntegrity());
  }

  private checkIntegrity(): DbIntegrity {
    const sqlite = this.opts.sqlite;
    const integrity = (sqlite.pragma('integrity_check') as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .filter((line) => line !== 'ok')
      .slice(0, LIST_MAX);
    const foreign_keys = (
      sqlite.pragma('foreign_key_check') as { table: string; rowid: number | null; parent: string }[]
    )
      .slice(0, LIST_MAX)
      .map((r) => ({ table: r.table, rowid: r.rowid ?? null, parent: r.parent }));
    return { ok: integrity.length === 0 && foreign_keys.length === 0, integrity, foreign_keys };
  }

  migrations(): DbMigrations {
    const { migrations, unknown } = migrationReport(this.opts.sqlite, this.opts.migrationsDir);
    return { migrations, pending: migrations.filter((m) => !m.applied).map((m) => m.tag), unknown };
  }

  /** Applies pending (also out-of-order) migrations after a copy; refused when nothing is pending. */
  applyMigrations(actor: string): DbRepairResult {
    return this.remember('migrations', () => this.applyPending(actor));
  }

  private applyPending(actor: string): DbRepairResult {
    const { pending } = this.migrations();
    if (pending.length === 0) throw HttpError.conflict('no pending migrations');
    const backup = this.takeCopy(actor, `before migrations ${pending.join(', ')}`);
    const result = runMigrations(this.opts.sqlite, this.opts.migrationsDir);
    const what = `applied migrations ${result.applied.join(', ')}${
      result.outOfOrder.length ? ` (out of order: ${result.outOfOrder.join(', ')})` : ''
    }`;
    this.audit(actor, 'migrations', what, { applied: result.applied, backup: backup.name });
    return { ok: true, what, backup, applied: result.applied };
  }

  /** Repairs a node's stored status (a stuck cordon, a node left `draining`) after a copy, with the reason. */
  setNodeStatus(ref: string, status: NodeStatus, reason: string, actor: string): DbRepairResult {
    return this.remember('node_status', () => this.repairNodeStatus(ref, status, reason, actor));
  }

  private repairNodeStatus(ref: string, status: NodeStatus, reason: string, actor: string): DbRepairResult {
    const repos = this.opts.repos;
    const node = (repos.nodes.get(ref) ?? repos.nodes.getByName(ref)) as Node | undefined;
    if (!node) throw HttpError.notFound(`node ${ref.slice(0, 64)} not found`);
    const backup = this.takeCopy(actor, `before node ${node.name} status ${status}`);
    repos.nodes.update(node.id, { status, ...(status === 'cordoned' ? { cordon_reason: 'owner' } : {}) } as never);
    const what = `node ${node.name}: status ${node.status} → ${status} (${reason})`;
    this.audit(actor, 'node_status', what, {
      node_id: node.id,
      from: node.status,
      to: status,
      reason,
      backup: backup.name,
    });
    return { ok: true, what, backup };
  }

  /** Every TEXT column of every table, scanned for token-shaped values (the redactor's patterns and vault values). */
  scanSecrets(actor: string): DbSecretScan {
    return this.remember('scan', () => this.scan(actor));
  }

  private scan(actor: string): DbSecretScan {
    const sqlite = this.opts.sqlite;
    const tables = (
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((t) => t.name);
    const findings: DbSecretScan['findings'] = [];
    let values = 0;
    for (const table of tables) {
      const columns = (sqlite.pragma(`table_info(${quoteId(table)})`) as { name: string; type: string }[]).filter(
        (c) => c.type === '' || /TEXT|CHAR|CLOB|JSON/i.test(c.type),
      );
      for (const col of columns) {
        let rows = 0;
        const stmt = sqlite.prepare(
          `SELECT ${quoteId(col.name)} AS v FROM ${quoteId(table)} WHERE typeof(${quoteId(col.name)}) = 'text'`,
        );
        for (const row of stmt.iterate() as Iterable<{ v: string }>) {
          values++;
          if (this.opts.redactor.redactString(row.v) !== row.v) rows++;
        }
        if (rows > 0) findings.push({ table, column: col.name, rows, expected: CREDENTIAL_TABLES.has(table) });
      }
    }
    const unexpected = findings.filter((f) => !f.expected);
    this.audit(
      actor,
      'scan_secrets',
      `secret scan: ${unexpected.length} column(s) with token-shaped values outside credential tables`,
      { findings: findings.map((f) => `${f.table}.${f.column}: ${f.rows}`) },
    );
    return { tables: tables.length, values, findings };
  }

  /**
   * Prepares one statement and refuses what never runs here (before an owner confirmation is asked, too): SQL errors,
   * several statements, kinds outside `./sql-guard.ts`, credential tables for controllers.
   */
  check(statement: string, actor: string): { stmt: Database.Statement; kind: 'read' | 'write' } {
    // Before prepare: compiling a PRAGMA already applies it.
    const early = precheckSql(statement);
    if (early) throw new HttpError(400, 'validation_failed', `SQL: ${early}`);
    let stmt: Database.Statement;
    try {
      stmt = this.opts.sqlite.prepare(statement);
    } catch (err) {
      throw new HttpError(400, 'validation_failed', `SQL: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (actor !== 'owner') {
      const used = this.credentialTables(statement);
      if (used.length) {
        throw new HttpError(
          403,
          'forbidden',
          `credential tables are the owner's: ${used.join(', ')} (the vault and owner-only values stay unread)`,
        );
      }
    }
    const kind = classifySql(statement, stmt);
    if (kind.kind === 'refused') throw new HttpError(400, 'validation_failed', `SQL: ${kind.reason}`);
    return { stmt, kind: kind.kind };
  }

  /**
   * One statement. Reads: rows with secrets redacted and secret columns hidden (credential tables refused for controllers). Writes need
   * `read_only: false`: a dry run rolls back and reports the rows it would change; a real write takes a copy first.
   */
  sql(
    input: { statement: string; read_only: boolean; dry_run: boolean; limit?: number | undefined },
    actor: string,
  ): DbSqlResult {
    const sqlite = this.opts.sqlite;
    const { stmt, kind } = this.check(input.statement, actor);
    if (kind === 'read') {
      const limit = input.limit ?? SQL_ROWS_DEFAULT;
      const defs = stmt.columns();
      const columns = defs.map((c) => c.name);
      const hide = hiddenColumns(input.statement, defs, this.views());
      const hidden = [...new Set(columns.filter((_, i) => hide[i]))];
      const rows: unknown[][] = [];
      let truncated = false;
      try {
        for (const row of stmt.raw(true).iterate() as Iterable<unknown[]>) {
          if (rows.length >= limit) {
            truncated = true;
            break;
          }
          rows.push(row.map((v, i) => (hide[i] && v !== null ? HIDDEN : this.cell(v))));
        }
      } catch (err) {
        throw this.failed(err, input.statement);
      }
      this.audit(actor, 'sql_read', `read: ${this.shown(input.statement)} (${rows.length} rows)`, {
        statement: this.shown(input.statement),
      });
      return {
        read_only: true,
        dry_run: false,
        columns,
        rows,
        truncated,
        ...(hidden.length ? { hidden } : {}),
        changes: 0,
        backup: null,
      };
    }
    if (input.read_only) {
      throw new HttpError(400, 'validation_failed', 'this statement writes: send it with read_only: false');
    }
    if (input.dry_run) {
      const effect = this.dryRun(stmt, input.statement);
      return { read_only: false, dry_run: true, columns: [], rows: [], truncated: false, ...effect, backup: null };
    }
    const backup = this.takeCopy(actor, 'before a SQL write');
    let effect: WriteEffect;
    try {
      effect = sqlite.transaction(() => this.write(stmt, input.statement))();
    } catch (err) {
      throw this.failed(err, input.statement);
    }
    this.audit(actor, 'sql_write', `write: ${this.shown(input.statement)} — ${effectText(effect, 'changed')}`, {
      statement: this.shown(input.statement),
      ...effect,
      backup: backup.name,
    });
    return { read_only: false, dry_run: false, columns: [], rows: [], truncated: false, ...effect, backup };
  }

  /** What the owner's confirmation of a SQL write shows: the dry run's row count (or why it fails). */
  preview(statement: string): string {
    try {
      const early = precheckSql(statement);
      if (early) return `Refused: ${early}`;
      const stmt = this.opts.sqlite.prepare(statement);
      const kind = classifySql(statement, stmt);
      if (kind.kind === 'refused') return `Refused: ${kind.reason}`;
      if (kind.kind === 'read') return 'Dry run: the statement only reads.';
      const effect = this.dryRun(stmt, statement);
      return `Dry run (rolled back): ${effectText(effect, 'would change')}. A copy of the database is taken before it runs.`;
    } catch (err) {
      return `Dry run failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`;
    }
  }

  private counts(): RowCounts {
    const sqlite = this.opts.sqlite;
    const rows = new Map<string, number>();
    const refs = new Map<string, number>();
    const tables = sqlite.pragma('table_list') as { schema: string; name: string; type: string }[];
    for (const t of tables) {
      // Not the search index (virtual and shadow tables, the rowid maps of VM-3103/3104): triggers keep it.
      if (t.schema !== 'main' || t.type !== 'table' || t.name.startsWith('sqlite_') || t.name.endsWith('_fts_ids'))
        continue;
      const cols = (sqlite.pragma(`foreign_key_list(${quoteId(t.name)})`) as { from: string; on_delete: string }[])
        .filter((k) => k.on_delete === 'SET NULL')
        .map((k) => `count(${quoteId(k.from)})`);
      const row = sqlite
        .prepare(`SELECT count(*) AS n, ${cols.join(' + ') || '0'} AS refs FROM ${quoteId(t.name)}`)
        .get() as { n: number; refs: number };
      rows.set(t.name, row.n);
      if (cols.length) refs.set(t.name, row.refs);
    }
    return { rows, refs };
  }

  /**
   * Runs a write (in the caller's transaction) and tells everything it changed: SQLite's own count leaves out the rows
   * deleted or changed through foreign keys (VM-2466), `total_changes()` adds what triggers write to the search index.
   * So the rows of every table are counted before and after.
   */
  private write(stmt: Database.Statement, statement: string): WriteEffect {
    const before = this.counts();
    const { changes } = stmt.run();
    const after = this.counts();
    const removed = [...before.rows]
      .map(([table, n]) => ({ table, rows: n - (after.rows.get(table) ?? 0) }))
      .filter((r) => r.rows > 0)
      .sort((a, b) => b.rows - a.rows || a.table.localeCompare(b.table));
    const gone = removed.reduce((n, r) => n + r.rows, 0);
    const cleared = [...before.refs]
      .filter(([table, n]) => after.rows.get(table) === before.rows.get(table) && n > (after.refs.get(table) ?? 0))
      .map(([table]) => table);
    // A delete's own rows are among those gone; any other write (REPLACE) changed its rows besides them.
    const sql = stripSqlComments(statement, true).trim();
    const deletes = /^(delete|drop)\b/i.test(sql) || (/^with\b/i.test(sql) && /\bdelete\s+from\b/i.test(sql));
    return { changes: deletes ? Math.max(changes, gone) : changes + gone, removed, cleared };
  }

  private dryRun(stmt: Database.Statement, statement: string): WriteEffect {
    const rollback = new Error('dry run');
    let effect: WriteEffect = { changes: 0, removed: [], cleared: [] };
    try {
      this.opts.sqlite.transaction(() => {
        effect = this.write(stmt, statement);
        throw rollback;
      })();
    } catch (err) {
      if (err !== rollback) throw this.failed(err, statement);
    }
    return effect;
  }

  /** Views of the database: SQLite's text of one may read any table. */
  private views(): string[] {
    const rows = this.opts.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all();
    return (rows as { name: string }[]).map((v) => v.name);
  }

  /** A statement that failed while it ran: SQLite quotes values in some messages (`bad JSON path: '…'`). */
  private failed(err: unknown, statement: string): HttpError {
    const why = readsSecrets(statement, this.views())
      ? 'the statement failed on a column with secrets, so its message is not shown'
      : this.opts.redactor.redactString(err instanceof Error ? err.message : String(err));
    return new HttpError(400, 'validation_failed', `SQL: ${why}`);
  }

  /** Credential tables a statement names (word match on the identifiers, quoted or not). */
  private credentialTables(statement: string): string[] {
    const words = new Set(statement.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []);
    return [...CREDENTIAL_TABLES].filter((t) => words.has(t));
  }

  private cell(v: unknown): unknown {
    if (typeof v === 'string') {
      const r = this.opts.redactor.redactString(v);
      return r.length > CELL_MAX ? `${r.slice(0, CELL_MAX)}…` : r;
    }
    if (typeof v === 'bigint') return Number(v);
    if (Buffer.isBuffer(v)) return `<blob ${v.length} bytes>`;
    return v;
  }

  private shown(statement: string): string {
    const s = this.opts.redactor.redactString(statement.replace(/\s+/g, ' ').trim());
    return s.length > 500 ? `${s.slice(0, 499)}…` : s;
  }

  private audit(actor: string, action: string, what: string, data: Record<string, unknown>): void {
    this.opts.events?.publish({
      type: DB_MAINTENANCE_EVENT,
      actor,
      summary: what,
      data: { action, what, ...data } as never,
    });
  }
}
