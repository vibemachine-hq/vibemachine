// Migration safety for live infrastructure changes (task VM-858): an infrastructure data migration takes a backup
// first and refuses to run without one; a dry run on a copy of the database prints the affected records; a rollback
// restores the pre-migration state and holds the migration.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdmin, type AdminIo } from '../admin.js';
import { BackupService } from '../backups/service.js';
import {
  applyDataMigrations,
  dataMigrationRecords,
  dryRunDataMigrations,
  formatDryRun,
  pendingDataMigrations,
  retryDataMigration,
  rollbackDataMigration,
  type DataMigration,
} from './data-migrations.js';
import { legacyGitProviders } from '../integrations/git-hosts-migration.js';
import { seedGitProviders } from '../../test/legacy-git-providers.js';
import { createMasterDatabase, type MasterDatabase } from './index.js';

const owners = (d: MasterDatabase) =>
  new Map(
    (
      d.sqlite.prepare('SELECT name, owner FROM legacy_git_providers ORDER BY name').all() as {
        name: string;
        owner: string | null;
      }[]
    ).map((g) => [g.name, g.owner]),
  );

/** A stand-in for VM-819: git providers become integrations, the old row is re-pointed. */
const toIntegrations: DataMigration = {
  id: 'TEST-integrations',
  title: 'git providers → integrations',
  infrastructure: true,
  tables: ['integrations', 'legacy_git_providers', 'secrets'],
  up(db) {
    for (const g of legacyGitProviders(db)) {
      if (g.name === 'obsolete' || db.repos.integrations.byName(g.name)) continue;
      db.repos.integrations.create({
        name: g.name,
        provider: g.kind,
        kinds: ['git'],
        url: g.url,
        auth: { method: 'token', secret: g.token_secret, username: null, extra: {} },
        settings: {},
        capabilities: [],
        allowed_projects: [],
        enabled: true,
        mcp: { enabled: false },
        health: { state: 'unknown', error: null, checked_at: null, since: null, failures: 0 },
        source: 'migrated',
        migrated_table: 'git_providers',
        migrated_key: g.name,
      });
      db.sqlite.prepare("UPDATE legacy_git_providers SET owner = 'migrated' WHERE name = ?").run(g.name);
    }
    db.sqlite.prepare("DELETE FROM legacy_git_providers WHERE name = 'obsolete'").run();
  },
};
const plain: DataMigration = {
  id: 'TEST-plain',
  title: 'not infrastructure',
  infrastructure: false,
  tables: [],
  up: () => undefined,
};

describe('data migrations (VM-858)', () => {
  let dir: string;
  let dbPath: string;
  let db: MasterDatabase;

  const seed = (d: MasterDatabase) => {
    seedGitProviders(d, [
      { name: 'gitea-lan', kind: 'gitea', url: 'https://gitea.example.com', token_secret: 'T' },
      { name: 'obsolete', kind: 'gitea', url: 'https://old.example.com' },
    ]);
    d.sqlite
      .prepare(
        "INSERT INTO secrets (name, value_enc, project_ids, created_at, updated_at) VALUES ('T', 'ciphertext!', '[]', 'x', 'x')",
      )
      .run();
  };
  const backupService = (d: MasterDatabase) =>
    new BackupService({
      dataDir: dir,
      sqlite: d.sqlite,
      globalConfig: () => undefined,
      vaultKey: 'none',
      version: VERSION,
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-datamig-'));
    dbPath = join(dir, 'vibemachine.db');
    db = createMasterDatabase({ path: dbPath });
    seed(db);
  });
  afterEach(() => {
    try {
      db.close();
    } catch {
      // closed by the test
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses an infrastructure migration without a backup or when the backup fails; nothing changes', async () => {
    await expect(applyDataMigrations(db, [toIntegrations])).rejects.toMatchObject({ code: 'backup_required' });
    await expect(
      applyDataMigrations(db, [toIntegrations], { backup: () => Promise.reject(new Error('disk full')) }),
    ).rejects.toMatchObject({ code: 'backup_failed', message: expect.stringMatching(/disk full/) });
    expect(db.repos.integrations.list()).toEqual([]);
    expect(dataMigrationRecords(db.sqlite)).toEqual([]);
    // A plain migration needs no backup; an in-memory database (tests) needs none either.
    expect(await applyDataMigrations(db, [plain])).toHaveLength(1);
    const mem = createMasterDatabase({ path: ':memory:' });
    expect(await applyDataMigrations(mem, [toIntegrations], { ephemeral: true })).toHaveLength(1);
    mem.close();
  });

  it('takes a backup first, records it and is a no-op on rerun', async () => {
    const order: string[] = [];
    const svc = backupService(db);
    const applied = await applyDataMigrations(db, [toIntegrations, plain], {
      backup: async (m) => {
        order.push(`backup:${m.id}`);
        expect(db.repos.integrations.list()).toEqual([]); // before the migration runs
        return svc.backupNow('data-migration');
      },
      log: (l) => order.push(l.split(':')[0]!),
    });
    expect(applied.map((r) => r.id)).toEqual(['TEST-integrations', 'TEST-plain']);
    expect(order[0]).toBe('backup:TEST-integrations');
    expect(applied[0]?.backup).toMatch(/vibem-backup-/);
    expect(applied[1]?.backup).toBeNull();
    expect(db.repos.integrations.list().map((i) => i.name)).toEqual(['gitea-lan']);
    expect(await applyDataMigrations(db, [toIntegrations, plain])).toEqual([]);
  });

  it('dry run: runs on a copy, prints the affected records (secret values masked), leaves the source alone', async () => {
    const result = await dryRunDataMigrations(db.sqlite, [toIntegrations]);
    expect(result.migrations).toEqual(['TEST-integrations']);
    expect(result.diff.integrations?.added).toEqual([
      expect.objectContaining({ name: 'gitea-lan', source: 'migrated', migrated_key: 'gitea-lan' }),
    ]);
    expect(result.diff.legacy_git_providers?.removed).toEqual([expect.objectContaining({ name: 'obsolete' })]);
    expect(result.diff.legacy_git_providers?.changed).toEqual([
      expect.objectContaining({ key: 'gitea-lan', after: expect.objectContaining({ owner: 'migrated' }) }),
    ]);
    expect(result.diff.secrets).toBeUndefined();
    const text = formatDryRun(result).join('\n');
    expect(text).toContain('integrations: 1 added, 0 removed, 0 changed');
    expect(text).toContain('git_providers: 0 added, 1 removed, 1 changed');
    expect(text).toContain('owner null → "migrated"');
    expect(text).not.toContain('ciphertext!');
    // The source is untouched.
    expect(db.repos.integrations.list()).toEqual([]);
    expect(owners(db).has('obsolete')).toBe(true);
    expect(pendingDataMigrations(db.sqlite, [toIntegrations])).toHaveLength(1);
    expect(formatDryRun(await dryRunDataMigrations(db.sqlite, []))).toEqual(['no pending data migrations']);
  });

  it('rollback restores the pre-migration state and holds the migration until retried', async () => {
    await applyDataMigrations(db, [toIntegrations], { backup: () => backupService(db).backupNow('data-migration') });
    // Work after the migration that the rollback discards with it.
    seedGitProviders(db, [{ name: 'later', kind: 'gitea', url: 'https://later.example.com' }]);
    db.close();

    const restored = await rollbackDataMigration('TEST-integrations', { dataDir: dir, dbPath });
    expect(restored).toMatch(/vibem-backup-/);
    db = createMasterDatabase({ path: dbPath });
    expect(db.repos.integrations.list()).toEqual([]);
    expect([...owners(db)]).toEqual([
      ['gitea-lan', null],
      ['obsolete', null],
    ]);
    expect(dataMigrationRecords(db.sqlite)).toEqual([
      expect.objectContaining({ id: 'TEST-integrations', status: 'rolled_back', backup: restored }),
    ]);
    // Held: a start of the same binary does not apply it again.
    expect(await applyDataMigrations(db, [toIntegrations], { backup: () => Promise.resolve('x') })).toEqual([]);
    expect(retryDataMigration(db.sqlite, 'TEST-integrations')).toBe(true);
    expect(pendingDataMigrations(db.sqlite, [toIntegrations])).toHaveLength(1);
    await expect(rollbackDataMigration('nope', { dataDir: dir, dbPath })).rejects.toMatchObject({
      code: 'unknown_migration',
    }); // A missing database is named, never created (VM-984).
    const missing = join(dir, 'missing.db');
    await expect(rollbackDataMigration('nope', { dataDir: dir, dbPath: missing })).rejects.toMatchObject({
      code: 'no_database',
    });
    expect(existsSync(missing)).toBe(false);
  });

  it('vibem-master migrate: status, --dry-run, rollback and retry', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: AdminIo = {
      readStdin: () => Promise.resolve(''),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { VIBEM_DATA_DIR: dir, VIBEM_DB_PATH: dbPath, VIBEM_MASTER_LOCK_WAIT_MS: '0' },
    };
    const deps = { dataMigrations: [toIntegrations] };
    expect(await runAdmin(['migrate'], io, deps)).toBe(0);
    expect(out.pop()).toBe('TEST-integrations  pending  infrastructure  git providers → integrations');
    // A dry run against a copy of "production" (here: a copy of this database file).
    const prodCopy = join(dir, 'prod-copy.db');
    await db.sqlite.backup(prodCopy);
    expect(await runAdmin(['migrate', '--dry-run', '--db', prodCopy], io, deps)).toBe(0);
    expect(out.join('\n')).toContain('integrations: 1 added');
    const prod = new Database(prodCopy, { readonly: true });
    expect(prod.prepare('SELECT count(*) AS n FROM integrations').get()).toEqual({ n: 0 });
    prod.close();
    out.length = 0;

    await applyDataMigrations(db, [toIntegrations], { backup: () => backupService(db).backupNow('data-migration') });
    db.close();
    expect(await runAdmin(['migrate', 'rollback', 'TEST-integrations'], io, deps), err.join('\n')).toBe(0);
    expect(out.pop()).toMatch(/^rolled back TEST-integrations: restored .*vibem-backup-/);
    expect(await runAdmin(['migrate', 'status'], io, deps)).toBe(0);
    expect(out.pop()).toMatch(/^TEST-integrations {2}rolled_back {2}infrastructure/);
    expect(await runAdmin(['migrate', 'retry', 'TEST-integrations'], io, deps)).toBe(0);
    expect(await runAdmin(['migrate', 'retry', 'TEST-integrations'], io, deps)).toBe(1);
    expect(await runAdmin(['migrate', 'bogus'], io, deps)).toBe(64);
    db = createMasterDatabase({ path: dbPath });
  });
});
