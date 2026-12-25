// Secret columns of a SQL read are hidden (task VM-2842), however the statement reaches them.
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import * as schema from '../db/schema.js';
import { DbMaintenance } from './service.js';
import { SECRET_COLUMNS } from './sql-secrets.js';

const HASH = 'plain-hash-of-the-owner';
let mdb: MasterDatabase;
let db: DbMaintenance;
const read = (statement: string) => db.sql({ statement, read_only: true, dry_run: false }, 'owner');

beforeAll(() => {
  mdb = memoryDb();
  mdb.repos.owner.initialize(HASH);
  mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  mdb.sqlite.exec('CREATE VIEW who AS SELECT password_hash AS p, id FROM owner');
  db = new DbMaintenance({
    sqlite: mdb.sqlite,
    dbName: 'x.db',
    backupDir: null,
    repos: mdb.repos,
    redactor: { redactString: (s: string) => s } as never,
  });
});
afterAll(() => mdb.close());

describe('secret columns of a SQL read', () => {
  it.each([
    'SELECT * FROM owner',
    'SELECT password_hash FROM owner',
    'SELECT "password_hash" AS name FROM [owner]',
    'SELECT substr(password_hash, 1) FROM owner',
    'SELECT hex(password_hash) FROM owner',
    'SELECT x FROM (SELECT password_hash AS x FROM owner)',
    'WITH t(x) AS (SELECT * FROM (SELECT password_hash FROM owner)) SELECT x FROM t',
    'SELECT name FROM projects UNION ALL SELECT password_hash FROM owner',
    'VALUES ((SELECT name FROM projects)), ((SELECT password_hash FROM owner))',
    'SELECT (SELECT password_hash FROM owner) AS name FROM projects',
    'SELECT json_group_array(password_hash) FROM owner',
    'SELECT p FROM who',
    "SELECT p || '' FROM who",
  ])('%s', (statement) => {
    const r = read(statement);
    const text = JSON.stringify(r.rows);
    expect(r.rows.length).toBeGreaterThan(0);
    expect(text).toContain('[hidden]');
    expect(text).not.toContain(HASH);
    expect(text).not.toContain(Buffer.from(HASH).toString('hex').toUpperCase());
    expect(r.hidden?.length).toBeGreaterThan(0);
  });

  it('other columns of those tables, counts and other tables stay readable', () => {
    expect(read('SELECT * FROM owner').rows[0]![0]).toBe(1);
    expect(read('SELECT * FROM owner').hidden).toEqual(['password_hash']);
    expect(read('SELECT count(*) FROM owner')).toMatchObject({ rows: [[1]] });
    expect(read('SELECT upper(name) FROM projects')).toMatchObject({ rows: [['SHOP']] });
    expect(read('SELECT upper(name) FROM projects').hidden).toBeUndefined();
  });

  it('an error does not quote the secret', () => {
    const fail = (statement: string, write = false) => {
      try {
        db.sql({ statement, read_only: !write, dry_run: write }, 'owner');
      } catch (err) {
        return err as Error & { statusCode: number };
      }
      throw new Error('did not fail');
    };
    const path = "json_extract('{}', (SELECT password_hash FROM owner))";
    for (const err of [fail(`SELECT ${path}`), fail(`UPDATE projects SET name = ${path}`, true)]) {
      expect(err.statusCode).toBe(400);
      expect(err.message).not.toContain(HASH);
    }
    expect(fail("SELECT json_extract('{}', 'nope')").message).toContain('nope');
  });

  it('every column of the schema that is named like a secret is listed', () => {
    const missing: string[] = [];
    for (const table of Object.values(schema)) {
      if (!is(table, SQLiteTable)) continue;
      const name = getTableName(table);
      for (const c of Object.values(getTableColumns(table)))
        if (/(^|_)(hash|enc|password)$/.test(c.name) && !SECRET_COLUMNS[name]?.includes(c.name))
          missing.push(`${name}.${c.name}`);
    }
    // A fingerprint of the old settings, to see whether they changed.
    expect(missing).toEqual(['integration_legacy_state.hash']);
  });
});
