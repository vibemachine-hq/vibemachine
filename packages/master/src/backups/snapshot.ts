/**
 * Backups of the master's state (SPEC §15 "Backups", task VM-6).
 *
 * A backup is a directory `<backups dir>/vibem-backup-<UTC stamp>/` with a `manifest.json` and a copy of:
 * - the database — a SQLite online backup (consistent while the master writes, WAL on), always named `vibemachine.db`;
 * - `master.key` — the vault key, when it lives in the data dir (a key from `VIBEM_MASTER_KEY[_FILE]` is not copied;
 *   the manifest says so and a restore needs the same key);
 * - `tls/` (the internal CA nodes pin), `git/` (built-in git hosting), `artifacts/`, `transcripts/` (optional),
 *   `registry/` (optional, large) and the in-process node's identity and settings (`node/*.json`, `accounts/`,
 *   `config/`, `skills/`, `mcp/`).
 * Disposable or rebuildable parts stay out: `mirror-cache/`, `nixpkgs/`, `spool/`, node tools/caches/workspaces,
 * `backups/` itself, lock files.
 *
 * A backup is written to a `.partial` directory and renamed when complete, so a listed backup is always whole. The
 * newest `keep` backups are kept. Git repos are copied refs first, objects last: git writes objects before it moves a
 * ref, so every copied ref finds its objects.
 *
 * Restore (`vibem-master restore <dir>`) runs with the master stopped (it takes the master lock), refuses a data dir
 * that already has state unless forced (then the old state moves to `<data>/pre-restore-<stamp>/`), checks the
 * database's checksum and integrity and copies everything back. The next start applies pending migrations as usual.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { scrubDatabaseCopy } from '../db/scrub.js';

export const BACKUP_FORMAT = 1;
export const BACKUP_PREFIX = 'vibem-backup-';
export const MANIFEST_FILE = 'manifest.json';
/** Name of the database inside a backup (restore writes it to `VIBEM_DB_PATH`). */
export const BACKUP_DB_FILE = 'vibemachine.db';
const PARTIAL_SUFFIX = '.partial';
const NAME_RE = /^vibem-backup-\d{8}T\d{6}(\d{3})?Z$/;

/** Parts of the data dir a backup copies (besides the database). */
export type BackupPart =
  'master.key' | 'tls' | 'git' | 'artifacts' | 'transcripts' | 'registry' | 'node' | 'doctor.json';

export interface BackupManifestEntry {
  /** Path relative to the data dir (and to the backup). */
  path: string;
  kind: 'file' | 'dir';
  files: number;
  bytes: number;
}

export interface BackupManifest {
  format: number;
  kind: 'vibemachine-backup';
  name: string;
  created_at: string;
  /** What asked for it: `manual` (API/CLI), `scheduled`, `admin` (local `vibem-master backup`). */
  trigger: string;
  vibem_version: string;
  /** Migrations applied to the backed-up database. */
  migrations: number;
  db: { file: string; bytes: number; sha256: string };
  /** `included`: `master.key` is in the backup; `external`: the key came from the environment (keep it yourself). */
  vault_key: 'included' | 'external' | 'none';
  entries: BackupManifestEntry[];
  /** Total bytes of the backup. */
  bytes: number;
}

export interface BackupInfo {
  name: string;
  path: string;
  created_at: string;
  bytes: number;
  migrations: number;
  vibem_version: string;
  trigger: string;
  vault_key: BackupManifest['vault_key'];
  parts: string[];
}

export interface CreateBackupOptions {
  /** The master data dir. */
  dataDir: string;
  /** The open database (online backup) or its file (opened read-only for the copy). */
  db: Database.Database | string;
  /** Where backups go (`backups.path`, default `<data dir>/backups`). */
  dir: string;
  /** Newest backups kept (older ones are removed after a successful backup); undefined = keep all. */
  keep?: number;
  transcripts?: boolean;
  registry?: boolean;
  /** Where the vault key came from (`dataDir` = `<data>/master.key`, copied; otherwise not). */
  vaultKey: 'data_dir' | 'external' | 'none';
  /** Applied migrations of the database (manifest). */
  migrations: number;
  version: string;
  trigger: string;
  now?: () => number;
  log?: (line: string) => void;
  progress?: (percent: number, message: string) => void;
  signal?: AbortSignal;
}

export interface CreateBackupResult {
  manifest: BackupManifest;
  path: string;
  /** Older backups removed by retention. */
  removed: string[];
}

/** Subdirectories of the in-process node's data dir that are state (the rest is tools, caches and workspaces). */
const NODE_STATE_DIRS = new Set(['accounts', 'config', 'skills', 'mcp']);

export function backupStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');
}

/** Writes a backup of the data dir; see the module comment for what it holds. */
export async function createBackup(opts: CreateBackupOptions): Promise<CreateBackupResult> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const progress = opts.progress ?? (() => undefined);
  const dataDir = resolve(opts.dataDir);
  const dir = resolve(opts.dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let created = now();
  let name = `${BACKUP_PREFIX}${backupStamp(created)}`;
  // Two backups in the same millisecond (tests): the next free stamp.
  while (existsSync(join(dir, name)) || existsSync(join(dir, name + PARTIAL_SUFFIX))) {
    created += 1;
    name = `${BACKUP_PREFIX}${backupStamp(created)}`;
  }
  const target = join(dir, name);
  const partial = target + PARTIAL_SUFFIX;
  await mkdir(partial, { mode: 0o700 });
  try {
    progress(5, 'database');
    const dbFile = join(partial, BACKUP_DB_FILE);
    if (typeof opts.db === 'string') {
      const src = new Database(opts.db, { readonly: true, fileMustExist: true });
      try {
        await src.backup(dbFile);
      } finally {
        src.close();
      }
    } else await opts.db.backup(dbFile);
    // Stored idempotent responses stay out of backups (task VM-325).
    scrubDatabaseCopy(dbFile);
    await chmod(dbFile, 0o600);
    const dbBytes = (await stat(dbFile)).size;
    const dbSha = await sha256(dbFile);
    log(`database: ${dbBytes} bytes, ${opts.migrations} migrations`);
    opts.signal?.throwIfAborted();

    const entries: BackupManifestEntry[] = [];
    const parts: { path: string; filter?: (rel: string, isDir: boolean) => boolean }[] = [];
    if (opts.vaultKey === 'data_dir') parts.push({ path: 'master.key' });
    parts.push({ path: 'tls' });
    parts.push({ path: 'git', filter: (rel) => !/^index-/.test(rel) });
    parts.push({ path: 'artifacts' });
    if (opts.transcripts !== false) parts.push({ path: 'transcripts' });
    if (opts.registry) parts.push({ path: 'registry' });
    parts.push({
      path: 'node',
      // Top-level files (identity, settings) and the state subdirectories only.
      filter: (rel, isDir) => {
        const top = rel.split('/')[0] as string;
        if (!rel.includes('/')) return isDir ? NODE_STATE_DIRS.has(top) : true;
        return NODE_STATE_DIRS.has(top);
      },
    });
    parts.push({ path: 'doctor.json' });
    let step = 0;
    for (const part of parts) {
      opts.signal?.throwIfAborted();
      step += 1;
      progress(10 + Math.round((80 * step) / parts.length), part.path);
      const src = join(dataDir, part.path);
      const st = await lstat(src).catch(() => null);
      if (!st) continue;
      const counts = { files: 0, bytes: 0 };
      if (st.isDirectory()) {
        await copyTree(src, join(partial, part.path), '', part.filter, counts, opts.signal);
        entries.push({ path: part.path, kind: 'dir', ...counts });
      } else if (st.isFile()) {
        await copyFile(src, join(partial, part.path));
        await chmod(join(partial, part.path), st.mode & 0o777);
        entries.push({ path: part.path, kind: 'file', files: 1, bytes: st.size });
      }
      const e = entries.at(-1);
      if (e?.path === part.path) log(`${part.path}: ${e.files} files, ${e.bytes} bytes`);
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      kind: 'vibemachine-backup',
      name,
      created_at: new Date(created).toISOString(),
      trigger: opts.trigger,
      vibem_version: opts.version,
      migrations: opts.migrations,
      db: { file: BACKUP_DB_FILE, bytes: dbBytes, sha256: dbSha },
      vault_key: opts.vaultKey === 'data_dir' ? 'included' : opts.vaultKey,
      entries,
      bytes: dbBytes + entries.reduce((n, e) => n + e.bytes, 0),
    };
    await writeFile(join(partial, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    await rename(partial, target);
    progress(95, 'retention');
    const removed = opts.keep ? await pruneBackups(dir, opts.keep) : [];
    for (const r of removed) log(`removed old backup ${r}`);
    if (opts.vaultKey === 'external')
      log('the vault key comes from VIBEM_MASTER_KEY / VIBEM_MASTER_KEY_FILE and is not in the backup: keep it safe');
    return { manifest, path: target, removed };
  } catch (err) {
    await rm(partial, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Removes all but the newest `keep` backups, and partial ones older than a day (a backup that died midway; a younger
 * one may still be written by `vibem-master backup` beside the job); returns the removed names.
 */
export async function pruneBackups(dir: string, keep: number, now = Date.now()): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const complete = names.filter((n) => NAME_RE.test(n)).sort();
  const removed: string[] = [];
  for (const n of names.filter((x) => x.startsWith(BACKUP_PREFIX) && x.endsWith(PARTIAL_SUFFIX))) {
    const st = await stat(join(dir, n)).catch(() => null);
    if (st && now - st.mtimeMs > 24 * 3600_000) {
      await rm(join(dir, n), { recursive: true, force: true });
      removed.push(n);
    }
  }
  for (const n of complete.slice(0, Math.max(0, complete.length - keep))) {
    await rm(join(dir, n), { recursive: true, force: true });
    removed.push(n);
  }
  return removed;
}

/** Complete backups in `dir`, newest first (a directory without a readable manifest is skipped). */
export async function listBackups(dir: string): Promise<BackupInfo[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: BackupInfo[] = [];
  for (const n of names
    .filter((x) => NAME_RE.test(x))
    .sort()
    .reverse()) {
    const m = await readManifest(join(dir, n)).catch(() => null);
    if (!m) continue;
    out.push({
      name: n,
      path: join(dir, n),
      created_at: m.created_at,
      bytes: m.bytes,
      migrations: m.migrations,
      vibem_version: m.vibem_version,
      trigger: m.trigger,
      vault_key: m.vault_key,
      parts: m.entries.map((e) => e.path),
    });
  }
  return out;
}

export async function readManifest(backupDir: string): Promise<BackupManifest> {
  const raw = await readFile(join(backupDir, MANIFEST_FILE), 'utf8').catch(() => {
    throw new Error(`${backupDir} is not a VibeMachine backup (no ${MANIFEST_FILE})`);
  });
  const m = JSON.parse(raw) as Partial<BackupManifest>;
  if (m.kind !== 'vibemachine-backup' || typeof m.format !== 'number' || !m.db || !Array.isArray(m.entries))
    throw new Error(`${backupDir}/${MANIFEST_FILE} is not a VibeMachine backup manifest`);
  if (m.format > BACKUP_FORMAT)
    throw new Error(`backup format ${m.format} is newer than this master understands (${BACKUP_FORMAT})`);
  return m as BackupManifest;
}

export interface RestoreOptions {
  /** The backup directory (`…/vibem-backup-<stamp>`). */
  from: string;
  dataDir: string;
  /** Where the database goes (`VIBEM_DB_PATH`). */
  dbPath: string;
  /** Replace existing state (moved to `<data>/pre-restore-<stamp>/`). */
  force?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

export interface RestoreResult {
  manifest: BackupManifest;
  /** Where the replaced state went (force only). */
  moved_aside: string | null;
  restored: string[];
}

/** Whether a data dir already holds master state (a database or one of the backed-up parts). */
export function existingState(dataDir: string, dbPath: string, manifest?: BackupManifest): string[] {
  const parts = new Set([
    'master.key',
    'tls',
    'git',
    'artifacts',
    'transcripts',
    ...(manifest?.entries ?? []).map((e) => e.path),
  ]);
  const found = [...parts].filter(
    (p) => existsSync(join(dataDir, p)) && !(p === 'transcripts' && isEmptyDir(join(dataDir, p))),
  );
  if (existsSync(dbPath)) found.unshift(basename(dbPath));
  return found;
}

/**
 * Restores a backup into `dataDir` (the master must be stopped — the caller holds its lock). Checks the database's
 * checksum and integrity before anything in the data dir changes.
 */
export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const from = resolve(opts.from);
  const dataDir = resolve(opts.dataDir);
  const dbPath = resolve(opts.dbPath);
  const manifest = await readManifest(from);
  const dbSrc = join(from, manifest.db.file);
  if ((await sha256(dbSrc)) !== manifest.db.sha256)
    throw new Error(`${dbSrc} does not match its checksum in the manifest: the backup is damaged`);
  const check = new Database(dbSrc, { readonly: true, fileMustExist: true });
  try {
    const result = check.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error(`the backed-up database fails its integrity check: ${String(result)}`);
  } finally {
    check.close();
  }
  for (const e of manifest.entries) {
    if (e.path.includes('..') || e.path.startsWith('/')) throw new Error(`bad entry ${e.path} in the manifest`);
    if (!existsSync(join(from, e.path))) throw new Error(`${e.path} is listed in the manifest but missing`);
  }
  const existing = existingState(dataDir, dbPath, manifest);
  let movedAside: string | null = null;
  if (existing.length > 0) {
    if (!opts.force)
      throw new Error(
        `${dataDir} already holds master state (${existing.join(', ')}); restore into a fresh data dir, or pass ` +
          '--force to move the current state aside first',
      );
    movedAside = join(dataDir, `pre-restore-${backupStamp(now())}`);
    await mkdir(movedAside, { recursive: true, mode: 0o700 });
    for (const suffix of ['', '-wal', '-shm']) {
      const f = dbPath + suffix;
      if (existsSync(f)) await rename(f, join(movedAside, basename(f)));
    }
    for (const p of existing.filter((p) => p !== basename(dbPath))) {
      const at = join(dataDir, p);
      if (!existsSync(at)) continue;
      if (p === 'node' && (await lstat(at)).isDirectory()) {
        // The in-process node keeps its tools, caches and workspaces (VM-1292): only the backed-up state moves aside.
        await mkdir(join(movedAside, p), { recursive: true, mode: 0o700 });
        for (const child of await readdir(at, { withFileTypes: true })) {
          if (child.isDirectory() && !NODE_STATE_DIRS.has(child.name)) continue;
          await rename(join(at, child.name), join(movedAside, p, child.name));
        }
      } else await rename(at, join(movedAside, p));
    }
    log(`current state moved to ${movedAside}`);
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  const tmp = `${dbPath}.restoring`;
  await copyFile(dbSrc, tmp);
  await chmod(tmp, 0o600);
  await rename(tmp, dbPath);
  const restored = [basename(dbPath)];
  log(`database restored to ${dbPath} (${manifest.migrations} migrations; newer ones apply at the next start)`);
  for (const e of manifest.entries) {
    const src = join(from, e.path);
    const dst = join(dataDir, e.path);
    if (e.kind === 'dir' && e.path === 'node') {
      // The in-process node's dir keeps what the backup does not hold (tools, caches, workspaces).
      for (const child of await readdir(src)) await rm(join(dst, child), { recursive: true, force: true });
    } else await rm(dst, { recursive: true, force: true });
    if (e.kind === 'dir') {
      await copyTree(src, dst, '', undefined, { files: 0, bytes: 0 });
    } else {
      await copyFile(src, dst);
      await chmod(dst, (await stat(src)).mode & 0o777);
    }
    restored.push(e.path);
    log(`${e.path}: ${e.files} files restored`);
  }
  if (manifest.vault_key === 'external')
    log('the backup holds no vault key: start the master with the same VIBEM_MASTER_KEY / VIBEM_MASTER_KEY_FILE');
  return { manifest, moved_aside: movedAside, restored };
}

/**
 * Copies a directory tree (files, dirs, symlinks; other types skipped). In every directory an `objects` entry goes
 * last (git: refs before objects). Files that vanish during the copy are skipped (retention, git repacks).
 */
async function copyTree(
  src: string,
  dst: string,
  rel: string,
  filter: ((rel: string, isDir: boolean) => boolean) | undefined,
  counts: { files: number; bytes: number },
  signal?: AbortSignal,
): Promise<void> {
  const st = await stat(src);
  await mkdir(dst, { recursive: true, mode: st.mode & 0o777 });
  await chmod(dst, st.mode & 0o777);
  let entries;
  try {
    entries = await readdir(src, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  entries.sort((a, b) => Number(a.name === 'objects') - Number(b.name === 'objects') || a.name.localeCompare(b.name));
  for (const e of entries) {
    signal?.throwIfAborted();
    const r = rel ? `${rel}/${e.name}` : e.name;
    const from = join(src, e.name);
    const to = join(dst, e.name);
    if (filter && !filter(r, e.isDirectory())) continue;
    try {
      if (e.isDirectory()) await copyTree(from, to, r, filter, counts, signal);
      else if (e.isSymbolicLink()) await symlink(await readlink(from), to);
      else if (e.isFile()) {
        await copyFile(from, to);
        const s = await stat(from);
        await chmod(to, s.mode & 0o777);
        counts.files += 1;
        counts.bytes += s.size;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

function isEmptyDir(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
