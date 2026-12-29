// Search rows are found by key (tasks and inbox items VM-3103, memory and transcripts VM-3104): an edit reads only its
// own rows, and the ids still point at the right rows after a VACUUM, in a scrubbed copy (backup, restore) and after an
// upgrade.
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
    ['memories', 'memories_fts', 'id, title, body, tags'],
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
  // Transcripts have many rows per run: the map holds exactly the rows of the index, each under its run.
  expect(sqlite.prepare('SELECT run_id, fts_rowid FROM transcripts_fts_ids ORDER BY fts_rowid').all()).toEqual(
    sqlite.prepare('SELECT run_id, rowid AS fts_rowid FROM transcripts_fts ORDER BY rowid').all(),
  );
  sqlite.exec("INSERT INTO transcripts_fts(transcripts_fts) VALUES ('integrity-check')");
}

/** The statement finds its rows by key: no table is read as a whole. */
function expectByKey(sqlite: Database.Database, stmt: string, name: string): void {
  const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${stmt}`).all() as { detail: string }[];
  for (const { detail } of plan) {
    // FTS5: `0:=` is a lookup by rowid, `0:>` a read from a rowid on, `0:` a read of the whole table.
    if (/VIRTUAL TABLE/.test(detail)) expect(detail, name).toMatch(/INDEX 0:[=>]$/);
    else expect(detail, name).not.toMatch(/^SCAN/);
  }
}

const find = (mdb: MasterDatabase, words: string) =>
  mdb.repos.search
    .search(searchQuery(words)!, { types: ['task', 'inbox', 'memory'], limit: 50 })
    .map((h) => h.title)
    .sort();

it('the triggers find search rows by rowid, never by reading the search table', () => {
  const { sqlite, close } = openDatabase({ path: ':memory:' });
  try {
    const triggers = sqlite
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('tasks', 'inbox_items', 'memories', 'runs', 'transcript_index')",
      )
      .all() as { name: string; sql: string }[];
    let checked = 0;
    for (const { name, sql } of triggers.filter((t) => /_fts_|transcript_index_/.test(t.name))) {
      const body = sql.slice(sql.indexOf('BEGIN') + 5, sql.lastIndexOf('END'));
      for (const stmt of body
        .split(';')
        .filter((s) => /^\s*(DELETE|UPDATE|INSERT.*SELECT.*transcripts_fts)/s.test(s))) {
        expectByKey(sqlite, stmt.replace(/\b(new|old)\.`\w+`/g, "'x'"), name);
        checked++;
      }
    }
    expect(checked).toBe(20);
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

const shop = (mdb: MasterDatabase) =>
  mdb.repos.projects.list()[0] ?? mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
const memory = (mdb: MasterDatabase, title: string, body = 'about walrus') =>
  mdb.repos.memory.create({ project_id: shop(mdb).id, kind: 'fact', title, body, tags: [], source: 'owner' });

/** A run whose transcript has these lines in the search index. */
function indexedRun(mdb: MasterDatabase, lines: string[]): string {
  const node = mdb.repos.nodes.list()[0] ?? mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  const { id } = mdb.repos.runs.create({
    project_id: shop(mdb).id,
    mode: 'dev',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [],
  });
  addLines(mdb, id, lines);
  return id;
}
function addLines(mdb: MasterDatabase, run: string, lines: string[]): void {
  const from = mdb.repos.transcriptIndex.indexedSeq(run);
  const rows = lines.map((text, i) => ({ seq: from + i + 1, text }));
  mdb.repos.transcriptIndex.add(run, rows, from + lines.length);
}
const findRuns = (mdb: MasterDatabase, words: string) =>
  mdb.repos.search
    .search(searchQuery(words)!, { types: ['run'], limit: 50 })
    .map((h) => h.id)
    .sort();

it('an older master on the migrated database keeps the transcript rows by key', () => {
  const mdb = createMasterDatabase({ path: ':memory:' });
  try {
    const [r1, r2] = [indexedRun(mdb, ['walrus']), indexedRun(mdb, ['walrus', 'seal'])];
    // What `remove` was before migration 0174 (the newest rows, so their rowids are given out again).
    mdb.sqlite.prepare('DELETE FROM transcripts_fts WHERE run_id = ?').run(r2);
    mdb.sqlite.prepare('DELETE FROM transcript_index WHERE run_id = ?').run(r2);
    expectInSync(mdb.sqlite);
    const r3 = indexedRun(mdb, ['walrus']);
    mdb.sqlite.prepare('DELETE FROM runs WHERE id = ?').run(r2);
    expect(findRuns(mdb, 'walrus')).toEqual([r1, r3].sort());
    expectInSync(mdb.sqlite);
  } finally {
    mdb.close();
  }
});

it('memory and transcript search follow every change, also after a VACUUM and in a restored copy', () => {
  let mdb = createMasterDatabase({ path: join(dir, 'master.db') });
  try {
    const [m1, m2, m3] = [memory(mdb, 'M1'), memory(mdb, 'M2'), memory(mdb, 'M3')];
    // Entries of runs that work at the same time lie between each other.
    const [r1, r2, r3] = [
      indexedRun(mdb, ['walrus', 'seal']),
      indexedRun(mdb, ['walrus', 'seal']),
      indexedRun(mdb, ['walrus', 'seal']),
    ];
    for (const r of [r1, r2, r3]) addLines(mdb, r, ['walrus again']);
    const deleteMemory = (id: string) => mdb.sqlite.prepare('DELETE FROM memories WHERE id = ?').run(id);

    deleteMemory(m1.id);
    mdb.repos.transcriptIndex.remove(r1);
    mdb.sqlite.exec('VACUUM');
    expect(find(mdb, 'walrus')).toEqual(['M2', 'M3']);
    expect(findRuns(mdb, 'walrus')).toEqual([r2, r3].sort());
    mdb.repos.memory.update(m2.id, { body: 'about penguin' });
    expect(find(mdb, 'walrus')).toEqual(['M3']);
    expect(find(mdb, 'penguin')).toEqual(['M2']);
    expectInSync(mdb.sqlite);

    const copy = join(dir, 'copy.db');
    copyDatabase(mdb.sqlite, copy, scrubDatabaseCopy);
    mdb.close();
    mdb = createMasterDatabase({ path: copy });
    expect(find(mdb, 'penguin')).toEqual(['M2']);
    expect(findRuns(mdb, 'again')).toEqual([r2, r3].sort());
    mdb.repos.memory.update(m3.id, { title: 'M3 penguin' });
    memory(mdb, 'M4');
    deleteMemory(m2.id);
    mdb.sqlite.prepare('DELETE FROM runs WHERE id = ?').run(r3); // the trigger
    addLines(mdb, r2, ['penguin']);
    addLines(mdb, r1, ['walrus']); // indexed anew
    expect(find(mdb, 'penguin')).toEqual(['M3 penguin']);
    expect(find(mdb, 'walrus')).toEqual(['M3 penguin', 'M4']);
    expect(findRuns(mdb, 'penguin')).toEqual([r2]);
    expect(findRuns(mdb, 'walrus')).toEqual([r1, r2].sort());
    expect(mdb.sqlite.prepare('SELECT count(*) FROM transcripts_fts').pluck().get()).toBe(5);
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
    const m = memory(mdb, 'Seal');
    mdb.sqlite.prepare('REPLACE INTO memories SELECT * FROM memories WHERE id = ?').run(m.id);
    expect(find(mdb, 'seal')).toEqual(['Seal']);
    expectInSync(mdb.sqlite);
    mdb.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
    mdb.repos.tasks.create({ project_id: project.id, title: 'Penguin' } as never);
    expectInSync(mdb.sqlite);
  } finally {
    mdb.close();
  }
});

it('the upgrade indexes the tasks, items, memory and transcripts that are there', () => {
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
    for (const n of [2, 1]) insert('memories', { id: `m${n}`, project_id: 'p1', title: `Walrus ${n}` });
    // Transcript rows as an older master wrote them, with a hole.
    const line = old.sqlite.prepare('INSERT INTO transcripts_fts(run_id, seq, text) VALUES (?, ?, ?)');
    for (const seq of [1, 2]) for (const run of ['r1', 'r2', 'r3']) line.run(run, seq, 'walrus');
    old.sqlite.exec("DELETE FROM transcripts_fts WHERE run_id = 'r1'");
    writeFileSync(journal, JSON.stringify(full));
    expect(runMigrations(old.sqlite, migrations).applied[0]).toMatch(/_search_fts_ids$/);
    expectInSync(old.sqlite);
    old.sqlite.exec("UPDATE tasks SET title = 'Penguin' WHERE id = 't1'; DELETE FROM inbox_items WHERE id = 'i1'");
    old.sqlite.exec("UPDATE memories SET title = 'Penguin' WHERE id = 'm1'; DELETE FROM memories WHERE id = 'm2'");
    expect(old.sqlite.prepare('SELECT count(*) FROM transcripts_fts_ids').pluck().get()).toBe(4);
    expectInSync(old.sqlite);
  } finally {
    old.close();
  }
});
