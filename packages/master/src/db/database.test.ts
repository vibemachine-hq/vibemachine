import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
      expect(tables.length).toBe(22);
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
