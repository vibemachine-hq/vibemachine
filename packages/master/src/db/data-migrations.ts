/**
 * Data migrations in code and the safety procedure for live infrastructure changes (task VM-858, SPEC §17.44.8).
 *
 * Schema changes stay drizzle SQL migrations (`drizzle/`, a database copy is written before they run). A data migration
 * rewrites records — git providers, registry, notification channels, accounts into integrations (VM-819) — and runs at
 * master start after the SQL migrations, once (recorded in `data_migrations`). One marked `infrastructure` touches what
 * the platform itself needs to ship a fix, so:
 * 1. **Backup first**: a full backup (`vibem-master backup`, the configured `backups.path`) is written before it runs;
 *    without one (no backup function, or the backup fails) it is refused and the master does not start on a half-done
 *    change. The backup's path is recorded with the migration.
 * 2. **Dry run**: {@link dryRunDataMigrations} runs pending migrations on a copy of a database (e.g. a copy of the
 *    production database) and returns a per-table diff of the affected records; `vibem-master migrate --dry-run`.
 * 3. **Rollback**: {@link rollbackDataMigration} restores the backup taken before a migration (master stopped) and
 *    marks it `rolled_back`, so the same binary does not apply it again on the next start (`migrate --retry <id>`
 *    releases it). Runbook: docs/OPERATIONS.md "Infrastructure migrations".
 * Each migration runs in one transaction with its record: it is applied completely or not at all.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { restoreBackup } from '../backups/snapshot.js';
import { hasLegacyRecords, INTEGRATIONS_MIGRATION_ID, syncLegacyIntegrations } from '../integrations/legacy.js';
import { GIT_HOSTS_MIGRATION_ID, gitHostsNeeded, migrateGitHosts } from '../integrations/git-hosts-migration.js';
import {
  migrateNotifyChannels,
  notifyChannelsNeeded,
  NOTIFY_CHANNELS_MIGRATION_ID,
} from '../integrations/notify-channels-migration.js';
import { migrateRegistry, registryMigrationNeeded, REGISTRY_MIGRATION_ID } from '../integrations/registry-migration.js';
import {
  migrateRemovedProviders,
  removedProvidersNeeded,
  REMOVED_PROVIDERS_MIGRATION_ID,
} from '../integrations/removed-providers-migration.js';
import {
  AI_RUN_MODES_MIGRATION_ID,
  aiRunModesNeeded,
  migrateAiRunModes,
} from '../integrations/ai-run-modes-migration.js';
import { MCP_MODES_MIGRATION_ID, mcpModesNeeded, migrateMcpModes } from '../integrations/mcp-modes-migration.js';
import { migrateNodeRunModes, NODE_RUN_MODES_MIGRATION_ID, nodeRunModesNeeded } from '../nodes/run-modes-migration.js';
import { LANE_DECISIONS_MIGRATION_ID, migrateLaneDecisions } from '../memory/stale.js';
import { migrateRules, rulesMigrationNeeded, RULES_MIGRATION_ID } from '../prompts/rules-migration.js';
import { migrateRunSummaries, RUN_SUMMARIES_MIGRATION_ID, runSummariesNeeded } from '../runs/summary-migration.js';
import {
  migrateVerificationLevel,
  VERIFICATION_LEVEL_MIGRATION_ID,
  verificationLevelNeeded,
} from '../config/verification-level-migration.js';
import { migrateUiMode, UI_MODE_MIGRATION_ID, uiModeMigrationNeeded } from '../preferences/service.js';
import { createMasterDatabase, type MasterDatabase } from './index.js';

export interface DataMigration {
  /** Stable id, e.g. `VM-819-integrations`. */
  id: string;
  title: string;
  /** Touches live infrastructure: backup first, dry run before deploying, rollback by restore. */
  infrastructure: boolean;
  /** Tables whose records the dry-run diff compares. */
  tables: readonly string[];
  /**
   * Whether the database holds anything this migration converts. False (a fresh install) records it as applied
   * without a backup first — there is nothing to restore — and still runs `up`. Default: true.
   */
  needed?(db: MasterDatabase): boolean;
  /** Applies the change; synchronous, inside the migration's transaction; idempotent (a rerun is a no-op). */
  up(db: MasterDatabase): void;
}

export interface DataMigrationRecord {
  id: string;
  title: string;
  infrastructure: boolean;
  status: 'applied' | 'rolled_back';
  backup: string | null;
  applied_at: string;
  rolled_back_at: string | null;
}

export class DataMigrationError extends Error {
  constructor(
    message: string,
    readonly code: 'backup_required' | 'backup_failed' | 'unknown_migration' | 'no_backup_recorded' | 'no_database',
  ) {
    super(message);
    this.name = 'DataMigrationError';
  }
}

export const SELF_UPDATE_PIPELINE_MIGRATION_ID = 'VM-1582-self-update-pipeline';

/** The data migrations of this build, in order. */
export const DATA_MIGRATIONS: readonly DataMigration[] = [
  {
    // VM-819 (SPEC §17.44.8): git providers, the registry setting, notification channels, accounts and the built-in
    // gitea MCP entry become integrations; the legacy settings pin the project roles. Old tables stay.
    id: INTEGRATIONS_MIGRATION_ID,
    title: 'Git providers, registry, notification channels, accounts and the gitea MCP entry become integrations',
    infrastructure: true,
    tables: ['integrations', 'integration_legacy_state', 'config', 'projects'],
    needed: hasLegacyRecords,
    up: (db) => {
      // Git hosts first (VM-3179): a database from before this migration never had rows for them.
      migrateGitHosts(db);
      syncLegacyIntegrations(db);
    },
  },
  {
    // VM-1595 (SPEC §4.10): lane decisions leave current memory (linked to their lane, stale once it is closed;
    // unlinked "Lane X opened" / "Lanes round" decisions stale); decisions of finished tasks go stale. Nothing deleted.
    id: LANE_DECISIONS_MIGRATION_ID,
    title: 'Lane decisions and decisions of finished tasks or closed lanes go stale',
    infrastructure: false,
    tables: ['memories'],
    up: (db) => {
      migrateLaneDecisions(db.repos);
    },
  },
  {
    // VM-1582 (SPEC §17.45.9): the self-update pipeline the master made on install.sh installs (VM-1345) used the
    // `self` target, which is gone; it is removed with its runs. A `self-update` pipeline the owner wrote stays.
    id: SELF_UPDATE_PIPELINE_MIGRATION_ID,
    title: 'The self-update pipeline the master created (self steps) is removed',
    infrastructure: false,
    tables: ['pipelines', 'pipeline_runs'],
    up: (db) => {
      removeSystemSelfUpdatePipeline(db);
    },
  },
  {
    // Settings v2 (VM-1693): the notification channels' own settings (`notifications.<channel>.*`) move onto their
    // integration rows, which leave the legacy mirror; the config sweep then drops the keys with a notice. Reads the
    // raw stored layer, so it runs before the app (and its sweep) starts.
    id: NOTIFY_CHANNELS_MIGRATION_ID,
    title:
      'Notification channel settings (ntfy, Telegram, Discord, Slack, Matrix, email, webhook) move to their integrations',
    infrastructure: true,
    tables: ['integrations', 'integration_legacy_state', 'config'],
    needed: notifyChannelsNeeded,
    up: (db) => {
      migrateNotifyChannels(db);
    },
  },
  {
    // Settings v2 (VM-1695): the registry setting (`registry.*` of every stored layer) moves onto the rows the
    // `registry` role names and the role; the mirrored registry rows leave the legacy mirror; the config sweep then
    // drops the keys with a notice. Reads the raw stored layers, so it runs before the app (and its sweep) starts.
    id: REGISTRY_MIGRATION_ID,
    title: 'The registry setting (kind, URL, namespace, login, secrets) moves to the registry role and its integration',
    infrastructure: true,
    tables: ['integrations', 'integration_legacy_state', 'config', 'projects'],
    needed: registryMigrationNeeded,
    up: (db) => {
      migrateRegistry(db);
    },
  },
  {
    // VM-1726: Gemini and OpenRouter are gone. Their accounts and integration rows are deleted (run history stays),
    // their names leave the stored account and ai role lists, and the owner gets a notice; the config sweep then
    // drops the settings that name the providers with its own notice.
    id: REMOVED_PROVIDERS_MIGRATION_ID,
    title: 'Gemini and OpenRouter accounts and integrations are removed',
    infrastructure: true,
    tables: ['accounts', 'integrations', 'integration_legacy_state', 'config', 'projects'],
    needed: removedProvidersNeeded,
    up: (db) => {
      migrateRemovedProviders(db);
    },
  },
  {
    // VM-1735 (SPEC §6.3.2): the additional instructions (`prompt_builder.extra`, `prompt_builder.<mode>.extra`) of every
    // stored layer move into that layer's versioned rules prompts (`rules`, `rules.<mode>`) with one notice. Reads the
    // raw stored layers, so it runs before the app (and its config sweep, which would drop the keys) starts.
    id: RULES_MIGRATION_ID,
    title: 'Additional instructions of the prompt builder move to the Rules page',
    infrastructure: false,
    tables: ['prompts', 'prompt_versions', 'config', 'projects'],
    needed: rulesMigrationNeeded,
    up: (db) => {
      migrateRules(db);
    },
  },
  {
    // VM-1903: research and design tasks run as dev runs (VM-1839/1840), so the "MCP for agents" modes of every
    // integration row lose `research`/`design` in favour of `dev`, with one notice naming the changed integrations.
    id: MCP_MODES_MIGRATION_ID,
    title: 'MCP for agents: the research and design run modes of integrations become dev',
    infrastructure: false,
    tables: ['integrations'],
    needed: mcpModesNeeded,
    up: (db) => {
      migrateMcpModes(db);
    },
  },
  {
    // VM-1904: research and design tasks run as dev runs (VM-1839/1840), so the owner-only `run_modes` of ai
    // integrations lose `research`/`design` in favour of `dev`, with one notice naming the changed integrations.
    id: AI_RUN_MODES_MIGRATION_ID,
    title: 'AI integrations: the research and design run modes become dev',
    infrastructure: false,
    tables: ['integrations'],
    needed: aiRunModesNeeded,
    up: (db) => {
      migrateAiRunModes(db);
    },
  },
  {
    // VM-1925 (VM-1762): worker runs keep their summary on the run; the ones in memory move there, with one notice.
    id: RUN_SUMMARIES_MIGRATION_ID,
    title: 'Run summaries of dev, test, merge, research and design runs move from memory onto their runs',
    infrastructure: false,
    tables: ['memories', 'runs'],
    needed: runSummariesNeeded,
    up: (db) => {
      migrateRunSummaries(db);
    },
  },
  {
    // VM-1756: the verification keys of every stored layer move to its nearest verification level, with one notice.
    // Once, not on every read: the keys stay valid as the level's exceptions.
    id: VERIFICATION_LEVEL_MIGRATION_ID,
    title: 'Verification settings become a verification level (quick, standard or thorough)',
    infrastructure: false,
    tables: ['config', 'projects'],
    needed: verificationLevelNeeded,
    up: (db) => {
      migrateVerificationLevel(db);
    },
  },
  {
    // VM-1779: a new install starts in simple mode; an install from before it (it has projects) keeps expert mode.
    id: UI_MODE_MIGRATION_ID,
    title: 'Installs from before simple mode keep the expert interface',
    infrastructure: false,
    tables: ['preferences'],
    needed: (db) => uiModeMigrationNeeded(db.repos),
    up: (db) => {
      migrateUiMode(db.repos);
    },
  },
  {
    // VM-2471: research and design tasks run as dev runs (VM-1839), so the node settings and the scopes of node mounts
    // and env vars lose these two modes, which had no effect, with one notice naming the changes.
    id: NODE_RUN_MODES_MIGRATION_ID,
    title: 'Node settings, mounts and env vars: the research and design run modes go',
    infrastructure: false,
    tables: ['nodes'],
    needed: nodeRunModesNeeded,
    up: (db) => {
      migrateNodeRunModes(db);
    },
  },
  {
    // VM-3179: the git provider records move onto their integrations, the default one into the global repo_host role,
    // and their table goes. Nothing is entered again: secrets, projects and repos keep their references.
    id: GIT_HOSTS_MIGRATION_ID,
    title: 'Git providers live on their integrations only; the git_providers table is dropped',
    infrastructure: true,
    tables: ['integrations', 'integration_legacy_state', 'config', 'projects', 'repos'],
    needed: gitHostsNeeded,
    up: (db) => {
      migrateGitHosts(db);
    },
  },
];

/** Removes the global `self-update` pipeline created by `system` whose steps use the retired `self` target. */
export function removeSystemSelfUpdatePipeline(db: Pick<MasterDatabase, 'repos'>): boolean {
  const p = db.repos.pipelines.getByName(null, 'self-update');
  if (!p || p.created_by !== 'system') return false;
  const usesSelf = [...p.steps, ...p.rollback_steps].some((s) => 'self' in (s.target as object));
  if (!usesSelf) return false;
  // Runs outlive a deleted pipeline (VM-2100); this system pipeline goes with its runs.
  db.repos.pipelineRuns.deleteByPipeline(p.id);
  return db.repos.pipelines.delete(p.id);
}

export function dataMigrationRecords(sqlite: Database.Database): DataMigrationRecord[] {
  return (
    sqlite.prepare('SELECT * FROM data_migrations ORDER BY applied_at, id').all() as Record<string, unknown>[]
  ).map((r) => ({
    id: String(r.id),
    title: String(r.title),
    infrastructure: Boolean(r.infrastructure),
    status: r.status === 'rolled_back' ? 'rolled_back' : 'applied',
    backup: r.backup == null ? null : String(r.backup),
    applied_at: String(r.applied_at),
    rolled_back_at: r.rolled_back_at == null ? null : String(r.rolled_back_at),
  }));
}

/** Migrations not recorded yet (applied and rolled-back ones are both skipped). */
export function pendingDataMigrations(
  sqlite: Database.Database,
  migrations: readonly DataMigration[] = DATA_MIGRATIONS,
): DataMigration[] {
  const done = new Set(dataMigrationRecords(sqlite).map((r) => r.id));
  return migrations.filter((m) => !done.has(m.id));
}

export interface ApplyOptions {
  /** Writes a full backup and returns its path; required before an infrastructure migration. */
  backup?: (migration: DataMigration) => Promise<string>;
  /** An in-memory database (tests): nothing outlives the process, so no backup is needed. */
  ephemeral?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Applies pending migrations in order. An infrastructure migration first gets a backup (refused without one); one
 * backup covers consecutive infrastructure migrations of the same start. Returns the applied records.
 */
export async function applyDataMigrations(
  db: MasterDatabase,
  migrations: readonly DataMigration[] = DATA_MIGRATIONS,
  opts: ApplyOptions = {},
): Promise<DataMigrationRecord[]> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const applied: DataMigrationRecord[] = [];
  let backup: string | null = null;
  for (const m of pendingDataMigrations(db.sqlite, migrations)) {
    const needsBackup = m.infrastructure && (m.needed?.(db) ?? true);
    if (needsBackup && backup === null && !opts.ephemeral) {
      if (!opts.backup) {
        throw new DataMigrationError(
          `data migration ${m.id} changes live infrastructure and needs a backup first; none can be written here`,
          'backup_required',
        );
      }
      try {
        backup = await opts.backup(m);
      } catch (err) {
        throw new DataMigrationError(
          `data migration ${m.id} not applied: the backup before it failed (${err instanceof Error ? err.message : String(err)})`,
          'backup_failed',
        );
      }
      log(`backup before data migration ${m.id}: ${backup}`);
    }
    const record: DataMigrationRecord = {
      id: m.id,
      title: m.title,
      infrastructure: m.infrastructure,
      status: 'applied',
      backup: needsBackup ? backup : null,
      applied_at: new Date(now()).toISOString(),
      rolled_back_at: null,
    };
    db.transaction(() => {
      m.up(db);
      db.sqlite
        .prepare(
          'INSERT INTO data_migrations (id, title, infrastructure, status, backup, applied_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(record.id, record.title, record.infrastructure ? 1 : 0, record.status, record.backup, record.applied_at);
    });
    log(`data migration ${m.id} applied`);
    applied.push(record);
  }
  return applied;
}

// ── dry run ──────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

export interface TableDiff {
  added: Row[];
  removed: Row[];
  changed: { key: string; before: Row; after: Row }[];
}

export interface DryRunResult {
  /** Pending migrations that ran on the copy. */
  migrations: string[];
  /** Per affected table; tables without differences are left out. */
  diff: Record<string, TableDiff>;
}

/** Columns whose values a diff never prints (encrypted secret values, password and token hashes). */
const MASKED_COLUMN = /^(value_enc|password_hash|hash|.*_hash|.*_enc)$/i;
const MASK = '[masked]';

function tableNames(sqlite: Database.Database): Set<string> {
  return new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (r) => r.name,
    ),
  );
}

/** Rows of a table by primary key (rowid without one), masked. */
function snapshot(sqlite: Database.Database, table: string): Map<string, Row> {
  const out = new Map<string, Row>();
  if (!tableNames(sqlite).has(table)) return out;
  const pk = (
    sqlite.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as { name: string; pk: number }[]
  )
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  const rows = sqlite.prepare(`SELECT rowid AS __rowid, * FROM "${table.replace(/"/g, '""')}"`).all() as Row[];
  for (const row of rows) {
    const { __rowid, ...rest } = row;
    const masked = Object.fromEntries(
      Object.entries(rest).map(([k, v]) => [k, MASKED_COLUMN.test(k) && v != null ? MASK : v]),
    );
    const key = pk.length ? pk.map((c) => String(rest[c])).join('|') : String(__rowid);
    out.set(key, masked);
  }
  return out;
}

function diffTable(before: Map<string, Row>, after: Map<string, Row>): TableDiff {
  const diff: TableDiff = { added: [], removed: [], changed: [] };
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) diff.added.push(row);
    else if (JSON.stringify(old) !== JSON.stringify(row)) diff.changed.push({ key, before: old, after: row });
  }
  for (const [key, row] of before) if (!after.has(key)) diff.removed.push(row);
  return diff;
}

/**
 * Runs the pending migrations on a copy of `source` (an open database or a file) — schema migrations first, as a
 * start would — and returns the affected records' diff. The copy is removed afterwards; `source` is never written.
 */
export async function dryRunDataMigrations(
  source: Database.Database,
  migrations: readonly DataMigration[] = DATA_MIGRATIONS,
): Promise<DryRunResult> {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-dry-run-'));
  const file = join(dir, 'copy.db');
  try {
    await source.backup(file);
    const copy = createMasterDatabase({ path: file });
    try {
      const pending = pendingDataMigrations(copy.sqlite, migrations);
      const tables = [...new Set(pending.flatMap((m) => m.tables))];
      const before = new Map(tables.map((t) => [t, snapshot(copy.sqlite, t)]));
      for (const m of pending) copy.transaction(() => m.up(copy));
      const diff: Record<string, TableDiff> = {};
      for (const t of tables) {
        const d = diffTable(before.get(t)!, snapshot(copy.sqlite, t));
        if (d.added.length || d.removed.length || d.changed.length) diff[t] = d;
      }
      return { migrations: pending.map((m) => m.id), diff };
    } finally {
      copy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The dry run as text lines: per table the added (+), removed (-) and changed (~) records. */
export function formatDryRun(result: DryRunResult): string[] {
  if (result.migrations.length === 0) return ['no pending data migrations'];
  const lines = [`pending data migrations: ${result.migrations.join(', ')}`];
  const tables = Object.keys(result.diff);
  if (tables.length === 0) lines.push('no records change');
  for (const t of tables) {
    const d = result.diff[t]!;
    lines.push(`${t}: ${d.added.length} added, ${d.removed.length} removed, ${d.changed.length} changed`);
    for (const r of d.added) lines.push(`  + ${JSON.stringify(r)}`);
    for (const r of d.removed) lines.push(`  - ${JSON.stringify(r)}`);
    for (const c of d.changed) {
      const fields = Object.keys(c.after).filter((k) => JSON.stringify(c.before[k]) !== JSON.stringify(c.after[k]));
      lines.push(
        `  ~ ${c.key}: ${fields.map((f) => `${f} ${JSON.stringify(c.before[f])} → ${JSON.stringify(c.after[f])}`).join(', ')}`,
      );
    }
  }
  return lines;
}

// ── rollback ─────────────────────────────────────────────────────────────────

export interface RollbackOptions {
  dataDir: string;
  dbPath: string;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Rolls a migration back (master stopped): restores the backup recorded with it — the whole data dir as it was
 * before — and records the migration as `rolled_back` in the restored database, so a start of the same binary does
 * not apply it again. The replaced state moves to `<data>/pre-restore-<time>/`. Returns the restored backup's path.
 */
export async function rollbackDataMigration(id: string, opts: RollbackOptions): Promise<string> {
  const now = opts.now ?? Date.now;
  let record: DataMigrationRecord | undefined;
  // Opening a missing file would create an empty database (task VM-984).
  if (opts.dbPath === ':memory:' || !existsSync(opts.dbPath)) {
    throw new DataMigrationError(`no master database at ${opts.dbPath}`, 'no_database');
  }
  {
    const db = createMasterDatabase({ path: opts.dbPath, migrate: false });
    try {
      record = dataMigrationRecords(db.sqlite).find((r) => r.id === id);
    } finally {
      db.close();
    }
  }
  if (!record) throw new DataMigrationError(`data migration ${id} has not run on this database`, 'unknown_migration');
  if (!record.backup) {
    throw new DataMigrationError(
      `data migration ${id} has no backup recorded; restore one by hand`,
      'no_backup_recorded',
    );
  }
  await restoreBackup({
    from: record.backup,
    dataDir: opts.dataDir,
    dbPath: opts.dbPath,
    force: true,
    now,
    ...(opts.log ? { log: opts.log } : {}),
  });
  // The restored database applies pending schema migrations here (the next start would anyway) and holds this one.
  const db = createMasterDatabase({ path: opts.dbPath });
  try {
    const at = new Date(now()).toISOString();
    db.sqlite
      .prepare(
        `INSERT INTO data_migrations (id, title, infrastructure, status, backup, applied_at, rolled_back_at)
         VALUES (?, ?, ?, 'rolled_back', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = 'rolled_back', rolled_back_at = excluded.rolled_back_at`,
      )
      .run(record.id, record.title, record.infrastructure ? 1 : 0, record.backup, record.applied_at, at);
  } finally {
    db.close();
  }
  return record.backup;
}

/** Releases a rolled-back migration: the next start applies it again (with a new backup first). */
export function retryDataMigration(sqlite: Database.Database, id: string): boolean {
  return sqlite.prepare("DELETE FROM data_migrations WHERE id = ? AND status = 'rolled_back'").run(id).changes > 0;
}
