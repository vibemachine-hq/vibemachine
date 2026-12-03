import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackupService } from './service.js';
import { createBackup, listBackups, readManifest, restoreBackup, type CreateBackupOptions } from './snapshot.js';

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
let clock = Date.parse('2026-12-03T10:00:00Z');
const base = (over: Partial<CreateBackupOptions> = {}): CreateBackupOptions => ({
  dataDir: data,
  db,
  dir: join(data, 'backups'),
  vaultKey: 'data_dir',
  migrations: 3,
  version: '0.8.0',
  trigger: 'manual',
  now: () => (clock += 1000),
  ...over,
});

describe('createBackup (task VM-6)', () => {
  it('copies the database online and the state parts; leaves caches, workspaces and lock files out', async () => {
    put('master.key', 'k'.repeat(32));
    put('tls/ca.crt');
    put('git/repos/a.git/HEAD');
    put('git/repos/a.git/objects/ab/cdef');
    put('git/index-123-abcd');
    put('artifacts/x/y.png');
    put('transcripts/r1.jsonl.gz');
    put('registry/blobs/sha');
    put('mirror-cache/a.git/HEAD');
    put('nixpkgs/index.json');
    put('spool/1.json');
    put('master.lock');
    put('node/node.json', '{"id":"n"}');
    put('node/accounts/acc1/.credentials.json');
    put('node/tools/claude/1.0/bin');
    put('node/workspaces/p/repo/file');
    db.exec("INSERT INTO t VALUES ('two')"); // in the WAL, not checkpointed

    const { manifest, path } = await createBackup(base());
    expect(manifest).toMatchObject({ kind: 'vibemachine-backup', vault_key: 'included', migrations: 3 });
    expect(manifest.entries.map((e) => e.path).sort()).toEqual(
      ['artifacts', 'git', 'master.key', 'node', 'tls', 'transcripts'].sort(),
    );
    const copy = new Database(join(path, 'vibemachine.db'), { readonly: true });
    expect(copy.prepare('SELECT v FROM t').pluck().all()).toEqual(['one', 'two']);
    copy.close();
    expect(existsSync(join(path, 'git/repos/a.git/objects/ab/cdef'))).toBe(true);
    expect(existsSync(join(path, 'git/index-123-abcd'))).toBe(false);
    expect(existsSync(join(path, 'node/node.json'))).toBe(true);
    expect(existsSync(join(path, 'node/accounts/acc1/.credentials.json'))).toBe(true);
    expect(existsSync(join(path, 'node/tools'))).toBe(false);
    expect(existsSync(join(path, 'node/workspaces'))).toBe(false);
    for (const gone of ['registry', 'mirror-cache', 'nixpkgs', 'spool', 'master.lock', 'backups'])
      expect(existsSync(join(path, gone)), gone).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(statSync(join(path, 'vibemachine.db')).mode & 0o777).toBe(0o600);
    expect(await readManifest(path)).toEqual(manifest);
  });

  it('leaves stored idempotent responses out of the copy, bytes included (task VM-325)', async () => {
    const secret = `vbm_${'s'.repeat(32)}`;
    db.exec('CREATE TABLE idempotency_keys (key TEXT, response TEXT)');
    db.prepare('INSERT INTO idempotency_keys VALUES (?, ?)').run('k', JSON.stringify({ secret }));
    const { path } = await createBackup(base());
    const copy = new Database(join(path, 'vibemachine.db'), { readonly: true });
    expect(copy.prepare('SELECT count(*) FROM idempotency_keys').pluck().get()).toBe(0);
    expect(copy.prepare('SELECT v FROM t').pluck().all()).toEqual(['one']);
    copy.close();
    expect(readFileSync(join(path, 'vibemachine.db')).includes(secret)).toBe(false);
    // The live database keeps them (a replay within 24 h still works).
    expect(db.prepare('SELECT count(*) FROM idempotency_keys').pluck().get()).toBe(1);
  });

  it('a key from the environment is not copied; transcripts and the registry follow the settings', async () => {
    put('master.key');
    put('transcripts/r1.jsonl');
    put('registry/blobs/sha');
    const { manifest } = await createBackup(base({ vaultKey: 'external', transcripts: false, registry: true }));
    expect(manifest.vault_key).toBe('external');
    expect(manifest.entries.map((e) => e.path)).toEqual(['registry']);
  });

  it('keeps the newest backups, lists them newest first and drops leftover partial ones', async () => {
    const stale = join(data, 'backups', 'vibem-backup-20200101T000000000Z.partial');
    const young = join(data, 'backups', 'vibem-backup-20200102T000000000Z.partial');
    mkdirSync(stale, { recursive: true });
    mkdirSync(young, { recursive: true });
    utimesSync(stale, new Date('2020-01-01'), new Date('2020-01-01'));
    const names: string[] = [];
    for (let i = 0; i < 4; i++) names.push((await createBackup(base({ keep: 2 }))).manifest.name);
    const list = await listBackups(join(data, 'backups'));
    expect(list.map((b) => b.name)).toEqual([names[3], names[2]]);
    expect(readdirSync(join(data, 'backups')).sort()).toEqual([names[2], names[3], basename(young)].sort());
  });

  it('a failed backup leaves nothing behind', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(createBackup(base({ signal: ac.signal }))).rejects.toThrow();
    expect(readdirSync(join(data, 'backups'))).toEqual([]);
  });
});

describe('restoreBackup (task VM-6)', () => {
  it('restores into a fresh data dir; refuses existing state unless forced; keeps node tools', async () => {
    put('master.key', 'key');
    put('git/repos/a.git/HEAD', 'ref: refs/heads/main');
    put('node/node.json', '{"id":"n"}');
    const { path } = await createBackup(base());
    const fresh = join(tmp, 'fresh');
    const r = await restoreBackup({ from: path, dataDir: fresh, dbPath: join(fresh, 'vibemachine.db') });
    expect(r.moved_aside).toBeNull();
    expect(readFileSync(join(fresh, 'master.key'), 'utf8')).toBe('key');
    expect(readFileSync(join(fresh, 'git/repos/a.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main');
    const restored = new Database(join(fresh, 'vibemachine.db'), { readonly: true });
    expect(restored.prepare('SELECT v FROM t').pluck().all()).toEqual(['one']);
    restored.close();

    await expect(restoreBackup({ from: path, dataDir: fresh, dbPath: join(fresh, 'vibemachine.db') })).rejects.toThrow(
      /already holds master state/,
    );
    writeFileSync(join(fresh, 'master.key'), 'changed');
    const forced = await restoreBackup({
      from: path,
      dataDir: fresh,
      dbPath: join(fresh, 'vibemachine.db'),
      force: true,
      now: () => clock,
    });
    expect(readFileSync(join(fresh, 'master.key'), 'utf8')).toBe('key');
    expect(readFileSync(join(forced.moved_aside!, 'master.key'), 'utf8')).toBe('changed');
  });

  it('refuses a damaged backup before touching the data dir', async () => {
    const { path } = await createBackup(base());
    writeFileSync(join(path, 'vibemachine.db'), 'garbage');
    const fresh = join(tmp, 'fresh');
    await expect(restoreBackup({ from: path, dataDir: fresh, dbPath: join(fresh, 'vibemachine.db') })).rejects.toThrow(
      /checksum/,
    );
    expect(existsSync(fresh)).toBe(false);
    await expect(restoreBackup({ from: tmp, dataDir: fresh, dbPath: join(fresh, 'x.db') })).rejects.toThrow(
      /not a VibeMachine backup/,
    );
  });
});

describe('BackupService (task VM-6)', () => {
  it('reads the global settings and is due when the newest backup is older than the interval', async () => {
    let now = Date.parse('2026-12-03T10:00:00Z');
    let config: Record<string, unknown> | undefined;
    const service = new BackupService({
      dataDir: data,
      sqlite: db,
      globalConfig: () => config as never,
      vaultKey: 'none',
      version: '0.8.0',
      now: () => now,
    });
    expect(service.dir()).toBe(join(data, 'backups'));
    expect(await service.due()).toBe(true);
    await createBackup(base({ now: () => now }));
    expect(await service.due()).toBe(false);
    now += 23 * 3600_000;
    expect(await service.due()).toBe(false);
    now += 3600_000;
    expect(await service.due()).toBe(true);
    config = { backups: { interval_hours: null } };
    expect(await service.due()).toBe(false);
    config = { backups: { path: join(tmp, 'elsewhere'), keep: 1 } };
    expect(service.dir()).toBe(join(tmp, 'elsewhere'));
    expect((await service.list()).items).toEqual([]);
  });
});
