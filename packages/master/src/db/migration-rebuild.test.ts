// VM-1269 (found by the VM-1223 backend bug hunt): runMigrations applies the pending migrations in ONE transaction,
// and `PRAGMA foreign_keys=OFF` is a no-op inside a transaction (SQLite docs). Before the fix the drizzle-kit
// table-rebuild pattern (`PRAGMA foreign_keys=OFF; CREATE __new_x; INSERT …; DROP TABLE x; ALTER … RENAME`) ran its
// DROP TABLE with foreign keys enforced, so the implicit DELETE cascaded into child tables. Real case: 0002_versions
// rebuilds `nodes`, which deleted every `devices` row and nulled every `runs.node_id`. Now the batch runs with foreign
// keys off and `PRAGMA foreign_key_check` before the commit rolls back a batch that leaves new violations.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MIGRATIONS_DIR, openDatabase, runMigrations } from './database.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-db-repro-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function journalUpTo(migrations: string, tag: string, full: { entries: { tag: string }[] }) {
  const at = full.entries.findIndex((e) => e.tag === tag);
  writeFileSync(
    join(migrations, 'meta', '_journal.json'),
    JSON.stringify({ ...full, entries: full.entries.slice(0, at + 1) }),
  );
}

it('a table-rebuild migration keeps the rows of child tables (devices, runs.node_id)', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const journalPath = join(migrations, 'meta', '_journal.json');
  const full = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };

  // openDatabase's pragmas (WAL, foreign_keys = ON, busy timeout); migrations applied by hand below.
  const { sqlite } = openDatabase({ path: join(dir, 'master.db'), migrate: false });
  try {
    // A database of release 0001 with a node, a device on it and a run placed on it.
    journalUpTo(migrations, '0001_auth', full);
    runMigrations(sqlite, migrations);
    sqlite
      .prepare(
        "INSERT INTO nodes (id, name, arch, labels, taints, capacity, work_windows) VALUES ('n1', 'pi', 'arm64', '{}', '[]', '{}', '[]')",
      )
      .run();
    sqlite.prepare("INSERT INTO devices (id, node_id, kind, match) VALUES ('d1', 'n1', 'usb', 'vid:pid')").run();
    sqlite
      .prepare(
        "INSERT INTO projects (id, slug, key_prefix, name, created_at, config_overrides) VALUES ('p1', 'shop', 'SHOP', 'shop', '2026-11-25T10:00:00Z', '{}')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO runs (id, project_id, mode, node_id, provider, model, effort, task_ids, created_at, usage, branches, commits) VALUES ('r1', 'p1', 'dev', 'n1', 'codex', 'm', 'low', '[]', '2026-11-25T10:00:00Z', '{}', '[]', '[]')",
      )
      .run();

    // Upgrade by one migration: 0002_versions rebuilds `nodes` (drizzle-kit's PRAGMA foreign_keys=OFF pattern).
    journalUpTo(migrations, '0002_versions', full);
    const result = runMigrations(sqlite, migrations);
    expect(result.applied).toEqual(['0002_versions']);

    expect(sqlite.prepare("SELECT id FROM nodes WHERE id = 'n1'").get()).toBeTruthy();
    const devices = sqlite.prepare('SELECT id FROM devices').all();
    const run = sqlite.prepare("SELECT node_id FROM runs WHERE id = 'r1'").get() as { node_id: string | null };
    expect({ devices: devices.length, runNode: run.node_id }).toEqual({ devices: 1, runNode: 'n1' });
  } finally {
    sqlite.close();
  }
});

/** A migrations folder with these `[tag, sql]` entries in journal order. */
function folder(name: string, entries: [string, string][]): string {
  const d = join(dir, name);
  mkdirSync(join(d, 'meta'), { recursive: true });
  for (const [tag, sql] of entries) writeFileSync(join(d, `${tag}.sql`), sql);
  const journal = {
    version: '7',
    dialect: 'sqlite',
    entries: entries.map(([tag], idx) => ({ idx, version: '6', when: 100 * (idx + 1), tag, breakpoints: true })),
  };
  writeFileSync(join(d, 'meta', '_journal.json'), JSON.stringify(journal));
  return d;
}

const BASE: [string, string] = [
  '0001_base',
  'CREATE TABLE parent (id text PRIMARY KEY);\n--> statement-breakpoint\n' +
    'CREATE TABLE child (id text PRIMARY KEY, parent_id text REFERENCES parent(id) ON DELETE CASCADE);',
];

function seeded(): Sqlite.Database {
  const sqlite = new Sqlite(join(dir, 'fk.db'));
  sqlite.pragma('foreign_keys = ON');
  runMigrations(sqlite, folder('base', [BASE]));
  sqlite.exec("INSERT INTO parent VALUES ('p1'); INSERT INTO child VALUES ('c1', 'p1');");
  return sqlite;
}

it('a migration that leaves a foreign-key violation rolls the whole batch back, foreign keys stay on', () => {
  const sqlite = seeded();
  try {
    const migrations = folder('bad', [
      BASE,
      ['0002_fine', 'CREATE TABLE extra (id integer);'],
      ['0003_orphans', "DELETE FROM parent WHERE id = 'p1';"],
    ]);
    expect(() => runMigrations(sqlite, migrations)).toThrow(/foreign-key violations \(child → parent: 1 row\)/);
    // Rolled back: no table of 0002, the parent and its child are still there, nothing recorded.
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'extra'").get()).toBeUndefined();
    expect(sqlite.prepare('SELECT count(*) AS n FROM child').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT count(*) AS n FROM parent').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({ n: 1 });
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  } finally {
    sqlite.close();
  }
});

it('a rebuild of a referenced table keeps its children; orphans the database already had do not block it', () => {
  const sqlite = seeded();
  try {
    // An orphan written by an older release (foreign keys off at the time).
    sqlite.pragma('foreign_keys = OFF');
    sqlite.exec("INSERT INTO child VALUES ('c0', 'gone');");
    sqlite.pragma('foreign_keys = ON');
    const migrations = folder('rebuild', [
      BASE,
      [
        '0002_rebuild',
        [
          'PRAGMA foreign_keys=OFF;',
          'CREATE TABLE __new_parent (id text PRIMARY KEY, name text);',
          'INSERT INTO __new_parent (id) SELECT id FROM parent;',
          'DROP TABLE parent;',
          'ALTER TABLE __new_parent RENAME TO parent;',
          'PRAGMA foreign_keys=ON;',
        ].join('\n--> statement-breakpoint\n'),
      ],
    ]);
    expect(runMigrations(sqlite, migrations).applied).toEqual(['0002_rebuild']);
    expect(sqlite.prepare('SELECT id, parent_id FROM child ORDER BY id').all()).toEqual([
      { id: 'c0', parent_id: 'gone' },
      { id: 'c1', parent_id: 'p1' },
    ]);
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  } finally {
    sqlite.close();
  }
});

it('0148 keeps pipeline runs and their logs, and later a deleted pipeline leaves them (VM-2100)', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const full = JSON.parse(readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const { sqlite } = openDatabase({ path: join(dir, 'master.db'), migrate: false });
  try {
    journalUpTo(migrations, '0147_git_grants', full);
    runMigrations(sqlite, migrations);
    sqlite
      .prepare(
        "INSERT INTO pipelines (id, name, triggers, rules, vars, secrets, steps, rollback_steps, created_by, created_at, updated_at) VALUES ('p1', 'deploy', '[]', '{}', '{}', '[]', '[]', '[]', 'owner', 't', 't')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO pipeline_runs (id, pipeline_id, pipeline_name, pipeline_version, trigger, vars, status, steps, created_by, created_at) VALUES ('r1', 'p1', 'deploy', 1, '{}', '{}', 'succeeded', '[]', 'owner', 't')",
      )
      .run();
    sqlite.prepare("INSERT INTO pipeline_run_logs (run_id, step, text) VALUES ('r1', 's', 'ok')").run();

    journalUpTo(migrations, '0148_pipeline_runs_outlive', full);
    expect(runMigrations(sqlite, migrations).applied).toEqual(['0148_pipeline_runs_outlive']);
    expect(sqlite.prepare("SELECT pipeline_id FROM pipeline_runs WHERE id = 'r1'").get()).toEqual({
      pipeline_id: 'p1',
    });
    expect(sqlite.prepare('SELECT text FROM pipeline_run_logs').all()).toEqual([{ text: 'ok' }]);

    sqlite.prepare("DELETE FROM pipelines WHERE id = 'p1'").run();
    expect(sqlite.prepare('SELECT count(*) AS n FROM pipeline_runs').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT count(*) AS n FROM pipeline_run_logs').get()).toEqual({ n: 1 });
  } finally {
    sqlite.close();
  }
});

it('0163 gives waiting deployed follow-ups the pipeline of that name in their project (VM-2376)', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const full = JSON.parse(readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const { sqlite } = openDatabase({ path: join(dir, 'master.db'), migrate: false });
  try {
    journalUpTo(migrations, '0162_pipeline_run_replaced', full);
    runMigrations(sqlite, migrations);
    // Only the follow-ups and pipelines matter here, not the projects and tasks they belong to.
    sqlite.pragma('foreign_keys = OFF');
    const pipeline = sqlite.prepare(
      "INSERT INTO pipelines (id, project_id, name, triggers, rules, vars, secrets, steps, rollback_steps, created_by, created_at, updated_at) VALUES (?, ?, 'prod', '[]', '{}', '{}', '[]', '[]', '[]', 'owner', 't', 't')",
    );
    pipeline.run('a', 'p1');
    pipeline.run('b', 'p2');
    const followup = sqlite.prepare(
      "INSERT INTO followups (id, project_id, task_id, kind, ref_id, env, \"for\", status, \"when\", created_by, created_at) VALUES (?, 'p2', 't', 'deployed', 'r', ?, 'dev', 'waiting', 'w', 'owner', 't')",
    );
    followup.run('f1', 'prod');
    followup.run('f2', 'renamed');
    followup.run('f3', null);
    // The SQL alone: a whole migration run checks foreign keys and would refuse the bare rows above.
    const sql = readFileSync(join(migrations, '0163_followup_pipeline.sql'), 'utf8');
    for (const part of sql.split('--> statement-breakpoint')) sqlite.exec(part);
    expect(sqlite.prepare('SELECT id, pipeline_id FROM followups ORDER BY id').all()).toEqual([
      { id: 'f1', pipeline_id: 'b' },
      { id: 'f2', pipeline_id: null },
      { id: 'f3', pipeline_id: null },
    ]);
  } finally {
    sqlite.close();
  }
});

it('0164 dates superseded memories by the younger of the two entries (VM-2387)', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const full = JSON.parse(readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const { sqlite } = openDatabase({ path: join(dir, 'master.db'), migrate: false });
  try {
    journalUpTo(migrations, '0163_followup_pipeline', full);
    runMigrations(sqlite, migrations);
    sqlite
      .prepare(
        "INSERT INTO projects (id, slug, key_prefix, name, created_at, config_overrides) VALUES ('p1', 'shop', 'SHOP', 'shop', '2026-01-01', '{}')",
      )
      .run();
    const add = sqlite.prepare(
      "INSERT INTO memories (id, project_id, kind, title, tags, task_ids, source, created_at, superseded_by) VALUES (?, 'p1', 'decision', ?, '[]', '[]', 'owner', ?, ?)",
    );
    add.run('old', 'old', '2026-01-01', null);
    add.run('new', 'new', '2026-06-01', null);
    add.run('by-new', 'x', '2026-02-01', 'new');
    add.run('by-old', 'y', '2026-03-01', 'old');
    journalUpTo(migrations, '0164_memory_superseded_at', full);
    expect(runMigrations(sqlite, migrations).applied).toEqual(['0164_memory_superseded_at']);
    expect(sqlite.prepare('SELECT id, superseded_at AS at FROM memories ORDER BY id').all()).toEqual([
      { id: 'by-new', at: '2026-06-01' },
      { id: 'by-old', at: '2026-03-01' },
      { id: 'new', at: null },
      { id: 'old', at: null },
    ]);
  } finally {
    sqlite.close();
  }
});

it('devices registered before the common registry stay, as SSH devices with their credential (VM-3120)', () => {
  const migrations = join(dir, 'drizzle');
  cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
  const full = JSON.parse(readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const { sqlite } = openDatabase({ path: join(dir, 'devices.db'), migrate: false });
  try {
    journalUpTo(migrations, '0177_network_devices', full);
    runMigrations(sqlite, migrations);
    sqlite
      .prepare(
        "INSERT INTO network_devices (id, name, host, port, username, credential, all_projects) VALUES ('d1', 'Board', '192.0.2.20', 2222, 'root', 'DEVICE_BOARD', 1)",
      )
      .run();
    const columns = (sqlite.pragma('table_info(secrets)') as { name: string; notnull: number; dflt_value: unknown }[])
      .filter((c) => c.notnull && c.dflt_value === null && !['name', 'created_for'].includes(c.name))
      .map((c) => c.name);
    sqlite
      .prepare(
        `INSERT INTO secrets (name, created_for${columns.map((c) => `, ${c}`).join('')}) VALUES ('DEVICE_BOARD', 'network_device:d1'${", ''".repeat(columns.length)})`,
      )
      .run();
    journalUpTo(migrations, '0178_test_devices', full);
    expect(runMigrations(sqlite, migrations).applied).toEqual(['0178_test_devices']);
    const row = sqlite.prepare('SELECT name, connection, credential, labels, all_projects FROM test_devices').get() as {
      connection: string;
    };
    expect({ ...row, connection: JSON.parse(row.connection) as unknown }).toEqual({
      name: 'Board',
      connection: { type: 'ssh', host: '192.0.2.20', port: 2222, username: 'root' },
      credential: 'DEVICE_BOARD',
      labels: '[]',
      all_projects: 1,
    });
    expect(sqlite.prepare('SELECT created_for FROM secrets').get()).toEqual({ created_for: 'test_device:d1' });
  } finally {
    sqlite.close();
  }
});
