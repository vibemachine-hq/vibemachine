// VM-2222: the dry run of a SQL write (POST /admin/db/sql) and the owner's confirmation of a controller's write count
// only the rows the statement names: a DELETE whose foreign keys cascade says "1 row would change" and removes the
// project with all its tasks, runs and messages. Expected: SPEC §15 "Database maintenance": the dry run "reports the
// rows it would change", and the owner approves the write on that number ("N rows would change").
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { DbMaintenance } from '../../../../packages/master/src/dbmaint/service.js';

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
