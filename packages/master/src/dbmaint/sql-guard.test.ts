// What POST /admin/db/sql may run (task VM-461): SQLite calls PRAGMA settings, ATTACH/DETACH and transaction control
// "read-only", so the guard classifies by keyword and an allowlist of reading pragmas — checked against real SQLite flags.
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { classifySql, precheckSql, stripSqlComments } from './sql-guard.js';

const db = new Database(':memory:');
db.exec('CREATE TABLE t (x text)');
afterAll(() => db.close());
const kind = (sql: string) => {
  expect(precheckSql(sql)).toBeNull();
  return classifySql(sql, db.prepare(sql)).kind;
};

describe('classifySql (VM-461)', () => {
  it.each([
    'SELECT 1',
    '  -- why\n select x from t',
    '/* c */ WITH a AS (SELECT 1) SELECT * FROM a',
    'VALUES (1)',
    "SELECT * FROM pragma_table_info('t')",
    'EXPLAIN QUERY PLAN SELECT * FROM t',
    'PRAGMA table_info(t)',
    "PRAGMA main.table_info('t')",
    'PRAGMA integrity_check',
    'PRAGMA foreign_key_check',
    'PRAGMA foreign_keys',
    'PRAGMA journal_mode;',
    'PRAGMA user_version',
    'SELECT \'PRAGMA foreign_keys=OFF; x\' AS "pragma"',
  ])('reads: %s', (sql) => expect(kind(sql)).toBe('read'));

  it.each([
    "INSERT INTO t VALUES ('a')",
    "UPDATE t SET x = 'b'",
    'DELETE FROM t',
    'DELETE FROM t RETURNING x',
    'WITH a AS (SELECT 1) DELETE FROM t',
    'CREATE TABLE u (y text)',
    'DROP TABLE t',
    'ALTER TABLE t ADD COLUMN y text',
  ])('writes: %s', (sql) => expect(kind(sql)).toBe('write'));

  it.each([
    'PRAGMA foreign_keys=OFF',
    'PRAGMA foreign_keys = 0',
    'PRAGMA /* x */ foreign_keys -- y\n = OFF',
    'PRAGMA writable_schema=1',
    'PRAGMA query_only=0',
    'PRAGMA journal_mode=DELETE',
    'PRAGMA journal_mode(DELETE)',
    'PRAGMA user_version=3',
    'PRAGMA optimize',
    'PRAGMA wal_checkpoint',
    'PRAGMA shrink_memory',
    'PRAGMA incremental_vacuum',
    "ATTACH DATABASE '/tmp/vibem-evil.db' AS a",
    'DETACH DATABASE main',
    'VACUUM',
    "VACUUM INTO '/tmp/vibem-copy.db'",
    'BEGIN',
    'SAVEPOINT s',
    'ANALYZE',
    'REINDEX',
    'EXPLAIN PRAGMA foreign_keys=OFF',
    'SELECT 1; PRAGMA foreign_keys=OFF',
    'PRAGMA foreign_keys=OFF; SELECT 1',
    'SELECT 1; SELECT 2',
  ])('refused: %s', (sql) => {
    const early = precheckSql(sql);
    if (early) return; // refused before prepare (which would already apply a PRAGMA)
    let stmt: Database.Statement;
    try {
      stmt = db.prepare(sql);
    } catch {
      return; // SQLite itself refuses it: never runs either.
    }
    expect(classifySql(sql, stmt).kind).toBe('refused');
  });

  it('refuses every PRAGMA setting before prepare', () => {
    for (const sql of [
      'PRAGMA foreign_keys=OFF',
      'PRAGMA query_only=1',
      'PRAGMA writable_schema=1',
      'EXPLAIN PRAGMA foreign_keys=OFF',
      'PRAGMA foreign_keys=OFF; SELECT 1',
      "PRAGMA journal_mode('off')",
    ]) {
      expect(precheckSql(sql), sql).toMatch(/PRAGMA|one statement/);
    }
  });

  it('strips comments but keeps literals that look like them', () => {
    expect(stripSqlComments('SELECT \'--x\' /* c */ , "/*y*/" -- z\n')).toBe('SELECT \'--x\'   , "/*y*/"  ');
    expect(stripSqlComments("SELECT 'it''s -- not'")).toBe("SELECT 'it''s -- not'");
  });
});
