// VM-1223 repro: runMigrations applies every pending migration inside ONE transaction with `foreign_keys = ON`.
// `PRAGMA foreign_keys=OFF` is a no-op inside a transaction (SQLite docs), so the drizzle-kit table-rebuild pattern
// (`PRAGMA foreign_keys=OFF; CREATE __new_x; INSERT …; DROP TABLE x; ALTER … RENAME; PRAGMA foreign_keys=ON`) runs
// its DROP TABLE with foreign keys enforced: the implicit DELETE fires ON DELETE CASCADE / SET NULL on child tables.
// Real case: 0002_versions rebuilds `nodes` → every `devices` row is deleted and every `runs.node_id` nulled.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MIGRATIONS_DIR, openDatabase, runMigrations } from '../../../../packages/master/src/db/database.js';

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
    sqlite
      .prepare("INSERT INTO devices (id, node_id, kind, match) VALUES ('d1', 'n1', 'usb', 'vid:pid')")
      .run();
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
