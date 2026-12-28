// The search rows of tasks and inbox items are found by key (VM-3103): an edit reads only its own row, and the ids
// still point at the right rows after a VACUUM, in a scrubbed copy (backup, restore) and after an upgrade.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { copyDatabase } from './copy.js';
import { MIGRATIONS_DIR, openDatabase, runMigrations } from './database.js';
import { createMasterDatabase, type MasterDatabase } from './index.js';
import { searchQuery } from './repositories/memory.js';
import { scrubDatabaseCopy } from './scrub.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-search-index-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Every id has one search row with the text of its task or item, and nothing else is indexed. */
function expectInSync(sqlite: Database.Database): void {
  for (const [table, fts, columns] of [
    ['tasks', 'tasks_fts', 'id, key, title, description, acceptance, labels'],
    ['inbox_items', 'inbox_fts', 'id, title, context, options'],
  ] as const) {
    const rows = sqlite.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).all();
    expect(sqlite.prepare(`SELECT ${columns} FROM ${fts} ORDER BY id`).all()).toEqual(rows);
    const byKey = sqlite.prepare(
      `SELECT f.id FROM ${fts}_ids m JOIN ${fts} f ON f.rowid = m.fts_rowid AND f.id = m.id`,
    );
    expect(byKey.all()).toHaveLength(rows.length);
    expect(sqlite.prepare(`SELECT count(*) FROM ${fts}_ids`).pluck().get()).toBe(rows.length);
    sqlite.exec(`INSERT INTO ${fts}(${fts}) VALUES ('integrity-check')`);
  }
}

const find = (mdb: MasterDatabase, words: string) =>
  mdb.repos.search
    .search(searchQuery(words)!, { types: ['task', 'inbox'], limit: 50 })
    .map((h) => h.title)
    .sort();

it('the triggers find search rows by rowid, never by reading the search table', () => {
  const { sqlite, close } = openDatabase({ path: ':memory:' });
  try {
    const triggers = sqlite
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('tasks', 'inbox_items')")
      .all() as { name: string; sql: string }[];
    let checked = 0;
    for (const { name, sql } of triggers.filter((t) => t.name.includes('_fts_'))) {
      const body = sql.slice(sql.indexOf('BEGIN') + 5, sql.lastIndexOf('END'));
      for (const stmt of body.split(';').filter((s) => /^\s*(DELETE|UPDATE)/.test(s))) {
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${stmt.replace(/\b(new|old)\.`\w+`/g, "'x'")}`).all() as {
          detail: string;
        }[];
        for (const { detail } of plan) {
          // FTS5: `0:=` is a lookup by rowid, `0:` a read of the whole table.
          if (/VIRTUAL TABLE/.test(detail)) expect(detail, name).toMatch(/INDEX 0:=$/);
          else expect(detail, name).not.toMatch(/^SCAN/);
        }
        checked++;
      }
    }
    expect(checked).toBe(10);
  } finally {
    close();
  }
});

it('search follows inserts, edits and deletes, also after a VACUUM and in a restored copy', () => {
  const path = join(dir, 'master.db');
  let mdb = createMasterDatabase({ path });
  try {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const task = (title: string) =>
      mdb.repos.tasks.create({ project_id: project.id, title, description: 'about walrus' } as never);
    const item = (title: string) =>
      mdb.repos.inbox.create({ project_id: project.id, type: 'question', title, context: 'about walrus' } as never);
    const [t1, t2, t3] = [task('T1'), task('T2'), task('T3')];
    const [i1, i2] = [item('I1'), item('I2')];
    const edit = (table: string, column: string, id: string, text: string) =>
      mdb.sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(text, id);

    // Holes in the rowids: a VACUUM closes those of tables without an explicit integer key.
    mdb.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(t1.id);
    mdb.sqlite.prepare('DELETE FROM inbox_items WHERE id = ?').run(i1.id);
    expect(find(mdb, 'walrus')).toEqual(['I2', 'T2', 'T3']);
    mdb.sqlite.exec('VACUUM');
    expect(find(mdb, 'walrus')).toEqual(['I2', 'T2', 'T3']);
    edit('tasks', 'description', t2.id, 'about penguin');
    edit('inbox_items', 'context', i2.id, 'about penguin');
    expect(find(mdb, 'walrus')).toEqual(['T3']);
    expect(find(mdb, 'penguin')).toEqual(['I2', 'T2']);
    expectInSync(mdb.sqlite);

    // A backup is a `VACUUM INTO` copy, scrubbed and vacuumed again; a restore opens it.
    const copy = join(dir, 'copy.db');
    copyDatabase(mdb.sqlite, copy, scrubDatabaseCopy);
    mdb.close();
    mdb = createMasterDatabase({ path: copy });
    expect(find(mdb, 'penguin')).toEqual(['I2', 'T2']);
    edit('tasks', 'description', t3.id, 'about penguin');
    task('T4');
    mdb.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(t2.id);
    expect(find(mdb, 'penguin')).toEqual(['I2', 'T3']);
    expect(find(mdb, 'walrus')).toEqual(['T4']);
    expectInSync(mdb.sqlite);
  } finally {
    mdb.close();
  }
});

it('a REPLACE leaves no second search row', () => {
  const mdb = createMasterDatabase({ path: ':memory:' });
  try {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Walrus' } as never);
    mdb.sqlite.prepare('REPLACE INTO tasks SELECT * FROM tasks WHERE id = ?').run(t.id);
    expect(find(mdb, 'walrus')).toEqual(['Walrus']);
    expectInSync(mdb.sqlite);
    mdb.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
    mdb.repos.tasks.create({ project_id: project.id, title: 'Penguin' } as never);
    expectInSync(mdb.sqlite);
  } finally {
    mdb.close();
  }
});

it('the upgrade indexes the tasks and items that are there', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const journal = join(migrations, 'meta', '_journal.json');
  const full = JSON.parse(readFileSync(journal, 'utf8')) as { entries: { tag: string }[] };
  const at = full.entries.findIndex((e) => e.tag.endsWith('_search_fts_ids'));
  writeFileSync(journal, JSON.stringify({ ...full, entries: full.entries.slice(0, at) }));

  const path = join(dir, 'old.db');
  const old = openDatabase({ path, migrate: false });
  try {
    runMigrations(old.sqlite, migrations);
    old.sqlite.exec(`
      INSERT INTO projects (id, slug, key_prefix, name, created_at, config_overrides)
        VALUES ('p1', 'shop', 'SHOP', 'shop', '2026-11-25T10:00:00Z', '{}');`);
    const insert = (table: string, row: Record<string, unknown>) => {
      // Fill the NOT NULL columns without a default, whatever this release has.
      const cols = old.sqlite.pragma(`table_info(${table})`) as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }[];
      for (const c of cols) {
        if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = /int/i.test(c.type) ? 1 : '[]';
      }
      const names = Object.keys(row);
      old.sqlite
        .prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`)
        .run(row);
    };
    for (const n of [2, 1])
      insert('tasks', { id: `t${n}`, project_id: 'p1', seq: n, key: `SHOP-${n}`, title: `Walrus ${n}` });
    insert('inbox_items', { id: 'i1', project_id: 'p1', title: 'Walrus?' });
    writeFileSync(journal, JSON.stringify(full));
    expect(runMigrations(old.sqlite, migrations).applied[0]).toMatch(/_search_fts_ids$/);
    expectInSync(old.sqlite);
    old.sqlite.exec("UPDATE tasks SET title = 'Penguin' WHERE id = 't1'; DELETE FROM inbox_items WHERE id = 'i1'");
    expectInSync(old.sqlite);
  } finally {
    old.close();
  }
});
