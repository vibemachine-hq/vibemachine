// VM-2466 (found by VM-2222): the dry run of a SQL write (POST /admin/db/sql) and the owner's confirmation of a controller's write count
// only the rows the statement names: a DELETE whose foreign keys cascade says "1 row would change" and removes the
// project with all its tasks, runs and messages. Expected: SPEC §15 "Database maintenance": the dry run "reports the
// rows it would change", and the owner approves the write on that number ("N rows would change").
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { DbMaintenance } from './service.js';

let mdb: MasterDatabase;
let dir: string;
let db: DbMaintenance;
const redactor = { redactString: (s: string) => s } as unknown as Redactor;
const DELETE = "DELETE FROM projects WHERE slug = 'shop'";

beforeEach(() => {
  mdb = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-cfgx-'));
  const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  for (let i = 0; i < 5; i++) mdb.repos.tasks.create({ project_id: project.id, title: `Task ${i}` } as never);
  db = new DbMaintenance({ sqlite: mdb.sqlite, dbName: 'vibemachine.db', backupDir: dir, repos: mdb.repos, redactor });
});
afterEach(() => {
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});
const tasks = () => (mdb.sqlite.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n;
const dryRun = (statement: string) => db.sql({ statement, read_only: false, dry_run: true }, 'owner').changes;

it('control: a write without cascades is counted', () => {
  expect(dryRun("UPDATE tasks SET title = 'x'")).toBe(5);
  expect(tasks()).toBe(5);
});

it('a dry run counts the rows a cascade removes', () => {
  expect(dryRun(DELETE)).toBeGreaterThanOrEqual(6); // the project and its five tasks
});

it("the owner's confirmation does not say that one row changes when six go", () => {
  const shown = db.preview(DELETE);
  db.sql({ statement: DELETE, read_only: false, dry_run: false }, 'owner');
  expect(tasks()).toBe(0); // the tasks are gone
  expect(shown).not.toContain('1 row would change');
});

it('names the tables that lose rows; the real write tells the same as its dry run', () => {
  const dry = db.sql({ statement: DELETE, read_only: false, dry_run: true }, 'owner');
  expect(dry.removed).toEqual(
    expect.arrayContaining([
      { table: 'tasks', rows: 5 },
      { table: 'projects', rows: 1 },
    ]),
  );
  // The search index's own tables are not data the owner loses (VM-3103).
  expect(dry.removed!.filter((r) => r.table.includes('_fts'))).toEqual([]);
  expect(dry.changes).toBe(dry.removed!.reduce((n, r) => n + r.rows, 0));
  expect(db.preview(DELETE)).toMatch(/rows would change \(deleted: tasks 5, .*projects 1/);
  const real = db.sql(
    { statement: `WITH x AS (SELECT 'shop' AS s) ${DELETE}`, read_only: false, dry_run: false },
    'owner',
  );
  expect({ changes: real.changes, removed: real.removed }).toEqual({ changes: dry.changes, removed: dry.removed });
});

it('a replaced row counts besides what its cascade removes; cleared references are named', () => {
  mdb.sqlite.exec(`CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id) ON DELETE CASCADE);
    CREATE TABLE n (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id) ON DELETE SET NULL);
    INSERT INTO p VALUES (1), (2); INSERT INTO c VALUES (1, 1), (2, 1); INSERT INTO n VALUES (1, 1), (2, 2);`);
  const run = (statement: string) => db.sql({ statement, read_only: false, dry_run: true }, 'owner');
  expect(run('REPLACE INTO p VALUES (1)')).toMatchObject({
    changes: 3,
    removed: [{ table: 'c', rows: 2 }],
    cleared: ['n'],
  });
  expect(run('DELETE FROM p WHERE id = 2')).toMatchObject({
    changes: 1,
    removed: [{ table: 'p', rows: 1 }],
    cleared: ['n'],
  });
  expect(run('INSERT INTO p VALUES (3)')).toMatchObject({ changes: 1, removed: [], cleared: [] });
});
