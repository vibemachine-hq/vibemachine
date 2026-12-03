// Database maintenance (task VM-461): a migration skipped by an out-of-order merge shows as such and is applied after
// a copy — on a throwaway migrations folder and an in-memory database.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const service = () =>
  new DbMaintenance({
    sqlite,
    dbName: 'vibemachine.db',
    backupDir: join(dir, 'backups'),
    repos: { nodes: {} as never },
    redactor: new Redactor(),
    migrationsDir: join(dir, 'drizzle'),
    now: () => Date.parse('2026-12-03T12:00:00.000Z'),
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
