import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { migrationState, runMigrations, type MigrationResult } from './database.js';
import { createMasterDatabase, MIGRATIONS_DIR, openDatabase } from './index.js';
import * as schema from './schema.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-db-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function appliedMigrations(sqlite: Database.Database): number {
  return (sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n;
}

/**
 * A project row written with raw SQL: databases of an older release lack newer columns, so the current repository
 * cannot insert into them.
 */
function rawProject(sqlite: Database.Database, id: string, slug: string): { id: string; slug: string } {
  sqlite
    .prepare(
      "INSERT INTO projects (id, slug, key_prefix, name, created_at, config_overrides) VALUES (?, ?, ?, ?, '2026-11-25T10:00:00Z', '{}')",
    )
    .run(id, slug, slug.toUpperCase().slice(0, 4), slug);
  return { id, slug };
}

const tables: SQLiteTable[] = Object.values(schema as Record<string, unknown>).filter((v): v is SQLiteTable =>
  is(v, SQLiteTable),
);

describe('openDatabase', () => {
  it('applies migrations on an empty database with WAL and foreign keys on', () => {
    const path = join(dir, 'nested', 'vibemachine.db');
    const { sqlite, close } = openDatabase({ path });
    try {
      expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(appliedMigrations(sqlite)).toBeGreaterThan(0);
      const names = (
        sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
      ).map((r) => r.name);
      for (const table of [
        'projects',
        'repos',
        'tasks',
        'milestones',
        'inbox_items',
        'runs',
        'nodes',
        'devices',
        'accounts',
        'memories',
        'prompts',
        'prompt_versions',
        'config',
        'secrets',
        'events',
        'push_subscriptions',
        'api_tokens',
        'schedules',
        'mcp_catalog',
      ]) {
        expect(names).toContain(table);
      }
    } finally {
      close();
    }
  });

  it('re-running on an existing database is a no-op and keeps the data', () => {
    const path = join(dir, 'vibemachine.db');
    const first = createMasterDatabase({ path });
    const project = first.repos.projects.create({ slug: 'sync-music', name: 'SyncMusic' });
    const task = first.repos.tasks.create({ project_id: project.id, title: 'Keep me' });
    const applied = appliedMigrations(first.sqlite);
    first.close();

    const second = createMasterDatabase({ path });
    try {
      expect(appliedMigrations(second.sqlite)).toBe(applied);
      expect(second.repos.projects.get(project.id)).toEqual(project);
      expect(second.repos.tasks.getByKey('SM-1')).toEqual(task);
      expect(second.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      second.close();
    }
  });

  it('applies a new migration to an existing database without losing data', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const path = join(dir, 'vibemachine.db');
    const first = createMasterDatabase({ path, migrationsDir: migrations });
    const project = first.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    first.close();

    // Simulate a later release that ships one more migration.
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const last = journal.entries.at(-1)!;
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag: '9999_test_extra' });
    writeFileSync(journalPath, JSON.stringify(journal));
    writeFileSync(
      join(migrations, '9999_test_extra.sql'),
      'CREATE TABLE `test_extra` (`id` text PRIMARY KEY NOT NULL);',
    );

    const second = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      expect(appliedMigrations(second.sqlite)).toBe(journal.entries.length);
      expect(second.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'test_extra'").get()).toBeTruthy();
      expect(second.repos.projects.get(project.id)).toEqual(project);
    } finally {
      second.close();
    }
  });

  it('migration 0033 grants provider access to existing repos except controller-added ones (task 414)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0033_repo_provider_access');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    // An old release's database: migrations only (the current repositories prepare statements for newer columns).
    const old = openDatabase({ path, migrationsDir: migrations });
    const project = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'alpha');
    const insert = old.sqlite.prepare(
      `INSERT INTO repos (id, project_id, name, role, remote, path, default_branch, push_allow, push_deny,
         agent_branch_pattern, merge_to) VALUES (?, ?, ?, 'code', 'http://git/x.git', ?, 'main', '[]', '[]', 'vibem/run-{run}', 'main')`,
    );
    insert.run('R1', project.id, 'mine', 'mine');
    insert.run('R2', project.id, 'loot', 'loot');
    const event = old.sqlite.prepare(
      "INSERT INTO events (id, ts, type, project_id, actor, data) VALUES (?, '2026-11-27T00:00:00Z', 'repo.created', ?, ?, ?)",
    );
    event.run('E1', project.id, 'owner', JSON.stringify({ repo: { id: 'R1' } }));
    event.run('E2', project.id, `controller:${project.id}`, JSON.stringify({ repo: { id: 'R2' } }));
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      expect(fresh.repos.repos.get('R1')?.provider_access).toBe(true);
      expect(fresh.repos.repos.get('R2')?.provider_access).toBe(false);
    } finally {
      fresh.close();
    }
  });

  it('migration 0152 trusts existing remotes only where the owner is known to have set them (VM-2270)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0152_repo_remote_trusted');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = openDatabase({ path, migrationsDir: migrations });
    const project = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'alpha');
    const insert = old.sqlite.prepare(
      `INSERT INTO repos (id, project_id, name, role, remote, path, default_branch, push_allow, push_deny,
         agent_branch_pattern, merge_to, provider_access)
       VALUES (?, ?, ?, ?, 'http://git/x.git', ?, 'main', '[]', '[]', 'vibem/run-{run}', 'main', ?)`,
    );
    const repo = (id: string, role = 'code', access = 0) => insert.run(id, project.id, id, role, id, access);
    repo('workspace', 'workspace');
    repo('hosted', 'code', 1);
    for (const id of ['with-project', 'by-owner', 'by-controller', 'reset', 'renamed', 'unknown']) repo(id);
    const event = old.sqlite.prepare(
      "INSERT INTO events (id, ts, type, project_id, actor, data) VALUES (?, '2026-11-27T00:00:00Z', ?, ?, ?, ?)",
    );
    const ctl = `controller:${project.id}`;
    const add = (n: number, type: string, actor: string, data: object) =>
      event.run(`E${n}`, type, project.id, actor, JSON.stringify(data));
    // The controller added `by-controller` again under a name the project was created with.
    add(1, 'project.created', 'owner', { repos: ['workspace', 'with-project', 'by-controller'] });
    add(2, 'repo.created', 'owner', { repo: { id: 'by-owner' } });
    for (const [i, id] of ['by-controller', 'reset', 'renamed'].entries()) {
      add(3 + i, 'repo.created', ctl, { repo: { id } });
    }
    add(6, 'repo.updated', 'owner', { repo: { id: 'reset' }, fields: ['remote'] });
    add(7, 'repo.updated', 'owner', { repo: { id: 'renamed' }, fields: ['name'] });
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      const trusted = fresh.repos.repos.list(project.id).filter((r) => r.remote_trusted);
      expect(trusted.map((r) => r.id).sort()).toEqual(['by-owner', 'hosted', 'reset', 'with-project', 'workspace']);
    } finally {
      fresh.close();
    }
  });

  it('migration 0157 trusts existing repo names by the last add or rename on record (VM-2272)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0157_repo_name_trusted');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = openDatabase({ path, migrationsDir: migrations });
    const mine = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'alpha');
    const theirs = rawProject(old.sqlite, '01PROJECT0000000000000000B', 'beta');
    old.sqlite.prepare('UPDATE projects SET created_by = ? WHERE id = ?').run('{"kind":"owner","id":null}', mine.id);
    old.sqlite
      .prepare('UPDATE projects SET created_by = ? WHERE id = ?')
      .run('{"kind":"controller","id":"global"}', theirs.id);
    const insert = old.sqlite.prepare(
      `INSERT INTO repos (id, project_id, name, role, remote, path, default_branch, push_allow, push_deny,
         agent_branch_pattern, merge_to, remote_trusted)
       VALUES (?, ?, ?, 'code', 'http://git/x.git', ?, 'main', '[]', '[]', 'vibem/run-{run}', 'main', ?)`,
    );
    const repo = (id: string, project = mine.id, trusted = 1) => insert.run(id, project, id, id, trusted);
    for (const id of ['by-owner', 'provisioned', 'renamed-away', 'confirmed', 'silent']) repo(id);
    repo('silent-remote', mine.id, 0);
    repo('silent-theirs', theirs.id);
    const event = old.sqlite.prepare(
      "INSERT INTO events (id, ts, type, project_id, actor, data) VALUES (?, '2026-11-27T00:00:00Z', ?, ?, ?, ?)",
    );
    const ctl = `controller:${mine.id}`;
    const add = (n: number, type: string, actor: string, data: object) =>
      event.run(`E${n}`, type, mine.id, actor, JSON.stringify(data));
    add(1, 'repo.created', 'owner', { repo: { id: 'by-owner' } });
    add(2, 'repo.updated', ctl, { repo: { id: 'by-owner' }, fields: ['merge_to'] });
    add(3, 'repo.created', ctl, { repo: { id: 'provisioned' } });
    add(4, 'repo.created', 'owner', { repo: { id: 'renamed-away' } });
    add(5, 'repo.updated', ctl, { repo: { id: 'renamed-away' }, fields: ['name'] });
    add(6, 'repo.created', ctl, { repo: { id: 'confirmed' } });
    add(7, 'repo.updated', 'owner', { repo: { id: 'confirmed' }, fields: ['name'] });
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      const trusted = fresh.repos.repos.listAll().filter((r) => r.name_trusted);
      expect(trusted.map((r) => r.id).sort()).toEqual(['by-owner', 'confirmed', 'silent']);
    } finally {
      fresh.close();
    }
  });

  it('migration 0126 records who created existing projects from the activity log, else the owner (task VM-1423)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0126_project_created_by');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = openDatabase({ path, migrationsDir: migrations });
    const byGlobal = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'scratch');
    const byRun = rawProject(old.sqlite, '01PROJECT0000000000000000B', 'spike');
    const byOwner = rawProject(old.sqlite, '01PROJECT0000000000000000C', 'shop');
    const silent = rawProject(old.sqlite, '01PROJECT0000000000000000D', 'old');
    const event = old.sqlite.prepare(
      "INSERT INTO events (id, ts, type, project_id, actor, data) VALUES (?, '2026-11-27T00:00:00Z', 'project.created', ?, ?, '{}')",
    );
    event.run('E1', byGlobal.id, 'controller:global');
    event.run('E2', byRun.id, 'run:01RUN000000000000000000001');
    event.run('E3', byOwner.id, 'owner');
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      const creator = (id: string) => fresh.repos.projects.get(id)?.created_by;
      expect(creator(byGlobal.id)).toEqual({ kind: 'controller', id: 'global' });
      expect(creator(byRun.id)).toEqual({ kind: 'run', id: '01RUN000000000000000000001' });
      expect(creator(byOwner.id)).toEqual({ kind: 'owner', id: null });
      expect(creator(silent.id)).toEqual({ kind: 'owner', id: null });
    } finally {
      fresh.close();
    }
  });

  it('migration 0075 renames Node.js and uname arch names of nodes to the Docker ones (task VM-304)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0075_node_arch');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    // Rows of that time, in plain SQL (later migrations add columns the repository writes).
    const old = createMasterDatabase({ path, migrationsDir: migrations });
    const ids: string[] = [];
    for (const arch of ['x64', 'arm64', 'aarch64', 'amd64', 'X86_64']) {
      const id = `01NODE${String(ids.length).padStart(20, '0')}`;
      insertOldNode(old, id, `node-${ids.length}`, arch, 'ready');
      ids.push(id);
    }
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      expect(ids.map((id) => fresh.repos.nodes.get(id)?.arch)).toEqual(['amd64', 'arm64', 'arm64', 'amd64', 'amd64']);
    } finally {
      fresh.close();
    }
  });

  it('migration 0166 clears why a run waits on tasks that left ready before the fix (VM-2960)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0166_clear_stale_run_wait');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = openDatabase({ path, migrationsDir: migrations });
    const project = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'alpha');
    const insert = old.sqlite.prepare(
      `INSERT INTO tasks (id, key, seq, project_id, title, acceptance, type, status, source, priority, depends_on, labels,
         mode, requirements, model_override, max_attempts, assumptions, created_by, created_at, updated_at, run_wait)
       VALUES (?, ?, ?, ?, 'Export', '[]', 'feature', ?, 'owner', 2, '[]', '[]', 'any', '{}', '{}', 3, '[]', 'owner',
         '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z', ?)`,
    );
    const wait = { reason: 'account big limited', since: '2026-12-20T00:00:00.000Z' };
    const statuses = ['ready', 'in_progress', 'review', 'done', 'cancelled'];
    statuses.forEach((status, i) =>
      insert.run(`T-${status}`, `AL-${i + 1}`, i + 1, project.id, status, JSON.stringify(wait)),
    );
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      const waits = statuses.map((s) => [s, fresh.repos.tasks.get(`T-${s}`)!.run_wait ?? null]);
      expect(waits).toEqual(statuses.map((s) => [s, s === 'ready' ? wait : null]));
    } finally {
      fresh.close();
    }
  });

  it('migration 0077 marks existing cordons as protocol mismatches (task VM-450)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0077_node_cordon_reason');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = createMasterDatabase({ path, migrationsDir: migrations });
    insertOldNode(old, '01NODE00000000000000000001', 'deck', 'amd64', 'cordoned');
    insertOldNode(old, '01NODE00000000000000000002', 'pi', 'arm64', 'ready');
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      expect(fresh.repos.nodes.get('01NODE00000000000000000001')).toMatchObject({
        status: 'cordoned',
        cordon_reason: 'protocol_mismatch',
      });
      expect(fresh.repos.nodes.get('01NODE00000000000000000002')).toMatchObject({
        status: 'ready',
        cordon_reason: null,
      });
    } finally {
      fresh.close();
    }
  });

  it('migration 0083 gives existing accounts distinct colours in creation order (task VM-348)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0083_account_color');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = createMasterDatabase({ path, migrationsDir: migrations });
    // Inserted out of creation order: the ULID decides, not the row order.
    for (const [id, name] of [
      ['01ACCT00000000000000000003', 'third'],
      ['01ACCT00000000000000000001', 'first'],
      ['01ACCT00000000000000000002', 'second'],
    ]) {
      old.sqlite
        .prepare(
          `INSERT INTO accounts (id, version, provider, name, kind, nodes, priority, state, usage_windows, allowed_projects)
           VALUES (?, 1, 'claude', ?, 'subscription', '[]', 0, 'ok', '{}', '[]')`,
        )
        .run(id, name);
    }
    old.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    const fresh = createMasterDatabase({ path, migrationsDir: migrations });
    try {
      expect(['first', 'second', 'third'].map((n) => fresh.repos.accounts.getByName(n)?.color)).toEqual([0, 1, 2]);
    } finally {
      fresh.close();
    }
  });

  it('backs the database up before pending migrations (on a copy of real data), keeps the newest 5 (task 179)', () => {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string; when: number }[] };
    const full = journal.entries.length;
    // "Old release": every migration but the last.
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }));
    const path = join(dir, 'data', 'vibemachine.db');
    const backupDir = join(dir, 'data', 'backups');
    const seen: { file: string; applied: number; pending: number }[] = [];
    const open = (now: number) =>
      createMasterDatabase({
        path,
        migrationsDir: migrations,
        backupDir,
        now: () => now,
        onBackup: (file, info) => seen.push({ file, ...info }),
      });
    const old = openDatabase({
      path,
      migrationsDir: migrations,
      backupDir,
      now: () => Date.parse('2026-11-25T10:00:00Z'),
      onBackup: (file, info) => seen.push({ file, ...info }),
    });
    const project = rawProject(old.sqlite, '01PROJECT0000000000000000A', 'alpha');
    old.close();
    // A brand-new database got no backup (nothing to lose).
    expect(seen).toEqual([]);

    // "New release": the full journal → one pending migration → backup first, then migrate.
    writeFileSync(journalPath, JSON.stringify(journal));
    const upgraded = open(Date.parse('2026-11-25T11:00:00Z'));
    expect(appliedMigrations(upgraded.sqlite)).toBe(full);
    expect(upgraded.repos.projects.get(project.id)).toMatchObject(project);
    upgraded.close();
    expect(seen).toEqual([
      { file: join(backupDir, `vibemachine-20261125T110000Z-m${full - 1}.db`), applied: full - 1, pending: 1 },
    ]);
    expect(statSync(seen[0]!.file).mode & 0o777).toBe(0o600);
    const copy = new Sqlite(seen[0]!.file, { readonly: true });
    try {
      expect(appliedMigrations(copy)).toBe(full - 1);
      expect(copy.prepare('SELECT slug FROM projects').all()).toEqual([{ slug: 'alpha' }]);
    } finally {
      copy.close();
    }

    // Up to date: no further backup.
    open(Date.parse('2026-11-25T12:00:00Z')).close();
    expect(seen).toHaveLength(1);

    // Retention: only the newest 5 copies stay.
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(backupDir, `vibemachine-2026010${i}T000000Z-m1.db`), '');
    }
    const extra = journal.entries.at(-1)!;
    writeFileSync(
      journalPath,
      JSON.stringify({
        ...journal,
        entries: [...journal.entries, { ...extra, idx: full, when: extra.when + 1000, tag: '9998_test_more' }],
      }),
    );
    writeFileSync(join(migrations, '9998_test_more.sql'), 'CREATE TABLE `test_more` (`id` text PRIMARY KEY NOT NULL);');
    open(Date.parse('2026-11-26T00:00:00Z')).close();
    const kept = readdirSync(backupDir).sort();
    expect(kept).toHaveLength(5);
    expect(kept.at(-1)).toBe(`vibemachine-20261126T000000Z-m${full}.db`);
    expect(kept).toContain(`vibemachine-20261125T110000Z-m${full - 1}.db`);
  });

  describe('out-of-order migrations (VM-455)', () => {
    const SQL: Record<string, string> = {
      '0001_a': 'CREATE TABLE a (id integer);',
      '0002_b': 'CREATE TABLE b (id integer);\n--> statement-breakpoint\nINSERT INTO b VALUES (2);',
      '0003_c': 'CREATE TABLE c (id integer);',
    };
    /** A migrations folder with these journal entries (`[tag, when]`, in journal order). */
    function folder(name: string, entries: [string, number][], sql: Record<string, string> = SQL): string {
      const d = join(dir, name);
      mkdirSync(join(d, 'meta'), { recursive: true });
      for (const [tag] of entries) writeFileSync(join(d, `${tag}.sql`), sql[tag] as string);
      const journal = {
        version: '7',
        dialect: 'sqlite',
        entries: entries.map(([tag, when], idx) => ({ idx, version: '6', when, tag, breakpoints: true })),
      };
      writeFileSync(join(d, 'meta', '_journal.json'), JSON.stringify(journal));
      return d;
    }
    function tables(sqlite: Database.Database): string[] {
      return (
        sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('a','b','c')").all() as {
          name: string;
        }[]
      )
        .map((r) => r.name)
        .sort();
    }

    it('a database with 1 and 3 applied and journal 1, 2, 3 gets 2 at startup', () => {
      const path = join(dir, 'ooo.db');
      const early = openDatabase({
        path,
        migrationsDir: folder('m13', [
          ['0001_a', 100],
          ['0003_c', 300],
        ]),
      });
      expect(tables(early.sqlite)).toEqual(['a', 'c']);
      early.close();
      const full = folder('m123', [
        ['0001_a', 100],
        ['0002_b', 200],
        ['0003_c', 300],
      ]);
      const reopened = new Sqlite(path);
      expect(migrationState(reopened, full)).toEqual({ applied: 2, known: 3, pending: ['0002_b'], unknown: 0 });
      reopened.close();
      const seen: MigrationResult[] = [];
      const later = openDatabase({ path, migrationsDir: full, onMigrated: (r) => seen.push(r) });
      try {
        expect(tables(later.sqlite)).toEqual(['a', 'b', 'c']);
        expect(later.sqlite.prepare('SELECT id FROM b').all()).toEqual([{ id: 2 }]);
        expect(seen).toEqual([{ applied: ['0002_b'], outOfOrder: ['0002_b'] }]);
        expect(migrationState(later.sqlite, full)).toEqual({ applied: 3, known: 3, pending: [], unknown: 0 });
        expect(runMigrations(later.sqlite, full)).toEqual({ applied: [], outOfOrder: [] });
      } finally {
        later.close();
      }
    });

    it('a re-stamped entry (same file) and a reformatted file (same stamp) are not applied twice', () => {
      const path = join(dir, 'restamp.db');
      openDatabase({
        path,
        migrationsDir: folder('m1', [
          ['0001_a', 100],
          ['0002_b', 200],
        ]),
      }).close();
      const restamped = folder('m2', [
        ['0001_a', 100],
        ['0002_b', 400],
      ]);
      const edited = folder(
        'm3',
        [
          ['0001_a', 100],
          ['0002_b', 200],
        ],
        { ...SQL, '0002_b': '-- edited\n' },
      );
      for (const migrationsDir of [restamped, edited]) {
        const h = openDatabase({ path, migrationsDir });
        try {
          expect(migrationState(h.sqlite, migrationsDir)).toMatchObject({ pending: [], unknown: 0 });
          expect(appliedMigrations(h.sqlite)).toBe(2);
        } finally {
          h.close();
        }
      }
    });

    it('rows of a newer build count as unknown, not as applied entries of this one', () => {
      const path = join(dir, 'newer.db');
      openDatabase({
        path,
        migrationsDir: folder('n13', [
          ['0001_a', 100],
          ['0003_c', 300],
        ]),
      }).close();
      const sqlite = new Sqlite(path);
      try {
        expect(
          migrationState(
            sqlite,
            folder('n12', [
              ['0001_a', 100],
              ['0002_b', 200],
            ]),
          ),
        ).toEqual({
          applied: 1,
          known: 2,
          pending: ['0002_b'],
          unknown: 1,
        });
      } finally {
        sqlite.close();
      }
    });

    it("treats a database migrated by drizzle's own migrator as up to date", () => {
      const sqlite = new Sqlite(':memory:');
      try {
        migrate(drizzle({ client: sqlite }), { migrationsFolder: MIGRATIONS_DIR });
        expect(migrationState(sqlite)).toMatchObject({ pending: [], unknown: 0 });
        expect(runMigrations(sqlite)).toEqual({ applied: [], outOfOrder: [] });
      } finally {
        sqlite.close();
      }
    });
  });

  it('uses an in-memory database for :memory:', () => {
    const { sqlite, close } = openDatabase({ path: ':memory:' });
    try {
      expect(sqlite.pragma('journal_mode', { simple: true })).toBe('memory');
      expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      close();
    }
  });

  it('committed migrations match the drizzle schema (run db:generate after schema changes)', () => {
    const { sqlite, close } = openDatabase({ path: ':memory:' });
    try {
      expect(tables.length).toBe(77);
      for (const table of tables) {
        const config = getTableConfig(table);
        const columns = (sqlite.pragma(`table_info(${config.name})`) as { name: string }[]).map((c) => c.name);
        expect(columns.sort(), config.name).toEqual(config.columns.map((c) => c.name).sort());
        const indexes = (sqlite.pragma(`index_list(${config.name})`) as { name: string }[]).map((i) => i.name);
        for (const index of config.indexes) expect(indexes, config.name).toContain(index.config.name);
      }
    } finally {
      close();
    }
  });
});

/** A node row as older schemas had it (only the columns every version since 0075 has). */
function insertOldNode(
  db: { sqlite: { prepare(sql: string): { run(...args: unknown[]): unknown } } },
  id: string,
  name: string,
  arch: string,
  status: string,
): void {
  db.sqlite
    .prepare(
      `INSERT INTO nodes (id, name, arch, status, labels, taints, capacity, work_windows, version)
       VALUES (?, ?, ?, ?, '{}', '[]', '{"max_runs":2,"min_free_ram_mb":512,"max_temp_c":80}', '[]', 1)`,
    )
    .run(id, name, arch, status);
}

describe('migration 0119 drops environments only when nothing uses them (VM-991)', () => {
  /** A database at the migration before 0119, its journal path and the full journal to restore. */
  function before0119() {
    const migrations = join(dir, 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === '0119_drop_environments');
    expect(at).toBeGreaterThan(0);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
    const path = join(dir, 'vibemachine.db');
    const old = openDatabase({ path, migrationsDir: migrations });
    return { old, path, migrations, restore: () => writeFileSync(journalPath, JSON.stringify(journal)) };
  }
  const tableNames = (sqlite: Database.Database) =>
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (t) => t.name,
    );

  it('refuses with every environment, deploy/script automation and deploy schedule named; runs once they are gone', () => {
    const { old, path, migrations, restore } = before0119();
    const p = rawProject(old.sqlite, '01PROJ00000000000000000001', 'shop');
    old.sqlite
      .prepare(
        "INSERT INTO environments (id, project_id, name, deploy, created_at, updated_at) VALUES ('01ENV000000000000000000001', ?, 'prod', '{\"kind\":\"script\",\"command\":\"x\"}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
      )
      .run(p.id);
    old.sqlite
      .prepare(
        'INSERT INTO automations (id, project_id, name, "when", "then", created_at, updated_at) VALUES (\'01AUTO00000000000000000001\', ?, \'ship it\', \'{"events":["run.merged"]}\', \'{"kind":"script","command":"make deploy"}\', \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')',
      )
      .run(p.id);
    old.sqlite
      .prepare(
        'INSERT INTO automations (id, project_id, name, "when", "then", created_at, updated_at) VALUES (\'01AUTO00000000000000000002\', ?, \'tell me\', \'{"events":["run.ended"]}\', \'{"kind":"inbox","title":"x"}\', \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')',
      )
      .run(p.id);
    old.close();
    restore();
    let error = '';
    try {
      openDatabase({ path, migrationsDir: migrations }).close();
    } catch (err) {
      error = (err as Error).message;
    }
    expect(error).toMatch(/^migration 0119_drop_environments refused: VibeMachine replaced environments/);
    expect(error).toContain('environments: shop/prod');
    expect(error).toContain('automations with a deploy or script action: ship it (01AUTO00000000000000000001)');
    expect(error).not.toContain('tell me');
    expect(error).toContain('vibem pipeline add');
    // Nothing was applied: the tables are still there.
    const still = new Sqlite(path);
    expect(tableNames(still)).toContain('environments');
    still.prepare("DELETE FROM environments WHERE name = 'prod'").run();
    still.prepare("DELETE FROM automations WHERE name = 'ship it'").run();
    still.close();
    const fresh = openDatabase({ path, migrationsDir: migrations });
    try {
      expect(tableNames(fresh.sqlite)).not.toContain('environments');
      expect(tableNames(fresh.sqlite)).not.toContain('deployments');
      const cols = (fresh.sqlite.prepare('PRAGMA table_info(secrets)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).not.toContain('environment_ids');
    } finally {
      fresh.close();
    }
  });

  it('a fresh database migrates straight through', () => {
    const db = openDatabase({ path: join(dir, 'new.db') });
    try {
      expect(tableNames(db.sqlite)).not.toContain('environments');
    } finally {
      db.close();
    }
  });
});
