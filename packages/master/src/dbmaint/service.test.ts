// Database maintenance (task VM-461): a migration skipped by an out-of-order merge shows as such and is applied after
// a copy — on a throwaway migrations folder and an in-memory database.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '@vibem/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMigrations } from '../db/database.js';
import { DbMaintenance } from './service.js';

let dir: string;
let sqlite: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-dbmaint-unit-'));
  const migrations = join(dir, 'drizzle');
  mkdirSync(join(migrations, 'meta'), { recursive: true });
  writeFileSync(
    join(migrations, 'meta', '_journal.json'),
    JSON.stringify({
      entries: [
        { tag: '0001_a', when: 1000 },
        { tag: '0002_b', when: 2000 },
      ],
    }),
  );
  writeFileSync(join(migrations, '0001_a.sql'), 'CREATE TABLE a (x text);');
  writeFileSync(join(migrations, '0002_b.sql'), 'CREATE TABLE b (y text);');
  sqlite = new Database(':memory:');
  // Only the newer one ran (the older one landed later through a merge).
  sqlite.exec('CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
  const b = readMigrations(migrations)[1]!;
  sqlite.exec(b.statements[0]!);
  sqlite.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)').run(b.hash, b.when);
});
afterEach(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

const service = (over: { redactor?: Redactor } = {}) =>
  new DbMaintenance({
    sqlite,
    dbName: 'vibemachine.db',
    backupDir: join(dir, 'backups'),
    repos: { nodes: {} as never },
    redactor: new Redactor(),
    migrationsDir: join(dir, 'drizzle'),
    now: () => Date.parse('2026-12-03T12:00:00.000Z'),
    ...over,
  });

describe('DbMaintenance migrations (VM-461)', () => {
  it('reports the skipped migration out of order and applies it after a copy', () => {
    const db = service();
    expect(db.migrations()).toEqual({
      migrations: [
        { tag: '0001_a', when: 1000, applied: false, out_of_order: true },
        { tag: '0002_b', when: 2000, applied: true, out_of_order: false },
      ],
      pending: ['0001_a'],
      unknown: 0,
    });
    const res = db.applyMigrations('owner');
    expect(res).toMatchObject({
      ok: true,
      applied: ['0001_a'],
      what: 'applied migrations 0001_a (out of order: 0001_a)',
    });
    expect(res.backup.name).toBe('vibemachine.db.bak-20261203T120000000Z');
    expect(db.migrations().pending).toEqual([]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeTruthy();
    // The copy was taken before: it has no table a.
    const copy = new Database(res.backup.path, { readonly: true });
    expect(copy.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeUndefined();
    copy.close();
  });

  it('refuses repairs without a place for copies (in-memory master)', () => {
    const db = new DbMaintenance({
      sqlite,
      dbName: 'vibemachine.db',
      backupDir: null,
      repos: { nodes: {} as never },
      redactor: new Redactor(),
      migrationsDir: join(dir, 'drizzle'),
    });
    expect(() => db.applyMigrations('owner')).toThrow(/no database file to copy/);
    expect(db.migrations().pending).toEqual(['0001_a']);
  });
});

describe('DbMaintenance last runs (VM-2835)', () => {
  it('keeps how each action ended: the result, a failure with its reason, never a scanned value', () => {
    const value = 'plain words kept in the vault';
    const redactor = new Redactor();
    redactor.addSecret(value);
    const db = service({ redactor });
    expect(db.last()).toEqual({ integrity: null, backup: null, migrations: null, node_status: null, scan: null });
    const integrity = db.integrity();
    const backup = db.backup('owner');
    const applied = db.applyMigrations('owner');
    expect(() => db.applyMigrations('owner')).toThrow('no pending migrations');
    sqlite.exec('CREATE TABLE leaky (note TEXT)');
    sqlite.prepare('INSERT INTO leaky VALUES (?)').run(value);
    const scan = db.scanSecrets('owner');
    expect(scan.findings).toEqual([{ table: 'leaky', column: 'note', rows: 1, expected: false }]);
    const at = '2026-12-03T12:00:00.000Z';
    // The copy a repair takes is the repair's: the last copy asked for stays the one shown.
    expect(applied.backup.name).not.toBe(backup.name);
    expect(db.last()).toEqual({
      integrity: { at, ms: 0, error: null, result: integrity },
      backup: { at, ms: 0, error: null, result: backup },
      migrations: { at, ms: 0, error: 'no pending migrations', result: null },
      node_status: null,
      scan: { at, ms: 0, error: null, result: scan },
    });
    expect(JSON.stringify(db.last())).not.toContain(value);
  });
});

describe('DbMaintenance SQL guard (VM-461)', () => {
  it('refuses connection-changing and file-writing statements, as reads and as writes, and runs none of them', () => {
    const db = service();
    sqlite.pragma('foreign_keys = ON');
    const evil = join(dir, 'evil.db');
    for (const statement of [
      'PRAGMA foreign_keys=OFF',
      'PRAGMA query_only=1',
      'PRAGMA writable_schema=1',
      `ATTACH DATABASE '${evil}' AS a`,
      `VACUUM INTO '${evil}'`,
      'BEGIN',
      'EXPLAIN PRAGMA foreign_keys=OFF',
      'PRAGMA foreign_keys=OFF; SELECT 1',
    ]) {
      for (const read_only of [true, false]) {
        expect(() => db.sql({ statement, read_only, dry_run: false }, 'owner'), statement).toThrow(
          /does not run here|PRAGMA|one statement/,
        );
      }
      expect(db.preview(statement)).toMatch(/^Refused: /);
    }
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('query_only', { simple: true })).toBe(0);
    expect(sqlite.inTransaction).toBe(false);
    expect(existsSync(evil)).toBe(false);
    // Reading pragmas still work.
    expect(db.sql({ statement: 'PRAGMA foreign_keys', read_only: true, dry_run: false }, 'owner').rows).toEqual([[1]]);
  });
});
