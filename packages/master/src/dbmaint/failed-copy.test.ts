// VM-2466 (found by VM-2222): a database copy that fails half-way (damaged file, full disk) stays in the backups directory under its
// normal name: GET /admin/db/backups lists it like a good copy, and the next copy that works prunes a good one for it.
// Expected: SPEC §15 "Database maintenance": "the newest 10 kept" are copies; a repair "takes a copy first", which the
// owner restores from. A failed attempt leaves no copy. The copy before migrations at the start (db/database.ts) has the
// same defect: every failed start leaves one more file, and the first start that works keeps the newest five names.
import {
  closeSync,
  cpSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { MIGRATIONS_DIR } from '../db/database.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { DbMaintenance } from './service.js';

let dir: string;
let mdb: MasterDatabase;
let clock: number;
const redactor = { redactString: (s: string) => s } as unknown as Redactor;
const service = (sqlite: MasterDatabase['sqlite'], keep = 10) =>
  new DbMaintenance({
    sqlite,
    dbName: 'vibemachine.db',
    backupDir: join(dir, 'backups'),
    repos: mdb.repos,
    redactor,
    keep,
    now: () => (clock += 60_000),
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-cfgx-'));
  clock = Date.parse('2026-12-22T10:00:00.000Z');
});
afterEach(() => {
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A master database with four damaged pages in the middle of the file: `VACUUM INTO` fails on it. */
function damagedDatabase(): string {
  const file = join(dir, 'vibemachine.db');
  mdb = createMasterDatabase({ path: file });
  mdb.sqlite.exec('CREATE TABLE filler (a TEXT)');
  const insert = mdb.sqlite.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 3000; i++) insert.run('x'.repeat(2000));
  mdb.close();
  const fd = openSync(file, 'r+');
  writeSync(fd, Buffer.alloc(4 * 4096, 0xff), 0, 4 * 4096, Math.floor((statSync(file).size / 4096) * 0.6) * 4096);
  closeSync(fd);
  return file;
}

it('a copy of a damaged database fails and is not listed as a copy', () => {
  mdb = createMasterDatabase({ path: damagedDatabase(), migrate: false });
  const db = service(mdb.sqlite);
  expect(() => db.backup('owner')).toThrow(/malformed/);
  expect(db.backups().items).toEqual([]);
  expect(readdirSync(join(dir, 'backups'))).toEqual([]);
});

it('a failed copy does not push a good one out', () => {
  mdb = memoryDb();
  let full = false;
  // SQLite on a full disk: the target file is started, then the statement fails.
  const sqlite = new Proxy(mdb.sqlite, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== 'prepare') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!full || !sql.startsWith('VACUUM INTO')) return stmt;
        return {
          run: (path: string) => {
            writeFileSync(path, 'SQLite format 3\0');
            throw new Error('database or disk is full');
          },
        };
      };
    },
  });
  const db = service(sqlite, 3);
  const good = [db.backup('owner'), db.backup('owner')].map((b) => b.name);
  full = true;
  expect(() => db.backup('owner')).toThrow(/full/);
  expect(() => db.backup('owner')).toThrow(/full/);
  full = false;
  const last = db.backup('owner').name;
  // Three good copies were taken and three are kept.
  expect(db.backups().items.map((b) => b.name)).toEqual([last, ...good.reverse()]);
});

it('control: three copies that work are all kept', () => {
  mdb = memoryDb();
  const db = service(mdb.sqlite, 3);
  for (let i = 0; i < 3; i++) db.backup('owner');
  expect(db.backups().items).toHaveLength(3);
});

it('a start that fails at the copy before its migrations leaves no file among the copies', () => {
  const file = damagedDatabase();
  // A newer build: one more migration.
  const migrationsDir = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrationsDir, { recursive: true });
  const path = join(migrationsDir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { idx: number; when: number; tag: string }[] };
  const last = journal.entries.at(-1)!;
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag: '9999_next' });
  writeFileSync(path, JSON.stringify(journal));
  writeFileSync(join(migrationsDir, '9999_next.sql'), 'CREATE TABLE next_build (a TEXT);');
  const backupDir = join(dir, 'backups');
  expect(() => createMasterDatabase({ path: file, migrationsDir, backupDir })).toThrow(/malformed/);
  expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([]);
});

it('what a killed master left of a copy goes with the next one', () => {
  mdb = memoryDb();
  const db = service(mdb.sqlite);
  const kept = db.backup('owner').name;
  writeFileSync(join(dir, 'backups', '.dbcopy-vibemachine.db.bak-1'), 'half');
  writeFileSync(join(dir, 'backups', '.dbcopy-vibemachine.db.bak-1-journal'), '');
  const next = db.backup('owner').name;
  expect(readdirSync(join(dir, 'backups')).sort()).toEqual([kept, next].sort());
});
