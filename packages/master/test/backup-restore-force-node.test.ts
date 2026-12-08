// VM-1292 (found by the VM-1223 backend bug hunt): `vibem-master restore --force` over an existing data dir (the
// self-update rollback path) moved the whole in-process node dir (`node/`) to pre-restore-<stamp>/, because `node` is
// a manifest entry, so the node's tools, caches and workspaces were gone after the restore. SPEC §15 Backups: "copies
// everything back (the in-process node keeps its tools and workspaces)". Now only the backed-up node state moves aside.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBackup, restoreBackup } from '../src/backups/snapshot.js';

let tmp: string;
let data: string;
let db: Database.Database;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-backups-'));
  data = join(tmp, 'data');
  mkdirSync(data, { recursive: true });
  db = new Database(join(data, 'vibemachine.db'));
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('one')");
});
afterEach(async () => {
  db.close();
  await rm(tmp, { recursive: true, force: true });
});
const put = (rel: string, content = rel) => {
  mkdirSync(join(data, rel, '..'), { recursive: true });
  writeFileSync(join(data, rel), content);
};

it('a forced restore over the live data dir keeps the in-process node tools and workspaces', async () => {
  put('master.key', 'key');
  put('node/node.json', '{"id":"n"}');
  put('node/accounts/a1/creds.json', '{}');
  put('node/tools/claude/1.0/bin', 'bin');
  put('node/workspaces/p/repo/uncommitted.txt', 'work in progress');
  const { path } = await createBackup({
    dataDir: data,
    db,
    dir: join(tmp, 'backups'),
    vaultKey: 'data_dir',
    migrations: 3,
    version: '0.8.0',
    trigger: 'manual',
    now: () => Date.parse('2026-12-03T10:00:00Z'),
  });
  db.close();
  db = new Database(':memory:');

  // Rollback after a failed update: the stopped master's data dir is restored in place.
  const r = await restoreBackup({
    from: path,
    dataDir: data,
    dbPath: join(data, 'vibemachine.db'),
    force: true,
    now: () => Date.parse('2026-12-03T11:00:00Z'),
  });
  expect(r.moved_aside).not.toBeNull();
  expect(existsSync(join(data, 'node/node.json'))).toBe(true);
  expect(existsSync(join(data, 'node/tools/claude/1.0/bin'))).toBe(true);
  expect(existsSync(join(data, 'node/workspaces/p/repo/uncommitted.txt'))).toBe(true);
  // Only the backed-up node state was moved aside; the restored state replaces it.
  const aside = r.moved_aside!;
  expect(existsSync(join(aside, 'node/node.json'))).toBe(true);
  expect(existsSync(join(aside, 'node/accounts/a1/creds.json'))).toBe(true);
  expect(existsSync(join(aside, 'node/tools'))).toBe(false);
  expect(existsSync(join(aside, 'node/workspaces'))).toBe(false);
  expect(existsSync(join(data, 'node/accounts/a1/creds.json'))).toBe(true);
});
