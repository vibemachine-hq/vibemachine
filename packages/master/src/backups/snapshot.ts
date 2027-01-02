/**
 * Backups of the master's state (SPEC §15 "Backups", task VM-6).
 *
 * A backup is a directory `<backups dir>/vibem-backup-<UTC stamp>/` with a `manifest.json` and a copy of:
 * - the database — a SQLite online backup (consistent while the master writes, WAL on), always named `vibemachine.db`;
 * - `master.key` — the vault key, when it lives in the data dir (a key from `VIBEM_MASTER_KEY[_FILE]` is not copied;
 *   the manifest says so and a restore needs the same key);
 * - `tls/` (the internal CA nodes pin), `git/` (built-in git hosting), `artifacts/`, `transcripts/` (optional),
 *   `registry/` and `project_files/` (optional, large) and the in-process node's identity and settings (`node/*.json`, `accounts/`,
 *   `config/`, `skills/`, `mcp/`).
 * Disposable or rebuildable parts stay out: `mirror-cache/`, `publish-cache/`, `nixpkgs/`, `spool/`, node tools/caches/workspaces,
 * `backups/` itself, lock files.
 *
 * A backup is written to a `.partial` directory and renamed when complete, so a listed backup is always whole. The
 * newest `keep` backups are kept, those of chosen parts counted apart ({@link pruneBackups}). Git repos are copied refs first, objects last: git writes objects before it moves a
 * ref, so every copied ref finds its objects.
 *
 * Restore (`vibem-master restore <dir>`) runs with the master stopped (it takes the master lock), refuses a data dir
 * that already has state unless forced (then the old state moves to `<data>/pre-restore-<stamp>/`), checks the
 * database's checksum and integrity and copies everything back. The next start applies pending migrations as usual.
 *
 * Parts (VM-1530, format 2): a backup may hold a subset ({@link BACKUP_PARTS}; the database too, and only some
 * built-in git repos). The manifest lists its parts; a restore puts back exactly those (a subset of repos repo by repo,
 * the other repos stay) and names what the backup lacks.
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
import { BACKUP_PARTS, type BackupPartId } from '@vibem/shared';
import Database from 'better-sqlite3';
import { scrubDatabaseCopy } from '../db/scrub.js';

/** 2 (VM-1530): `parts`, `repos`, an optional `db` and `vault_key: excluded`. */
export const BACKUP_FORMAT = 2;
export const BACKUP_PREFIX = 'vibem-backup-';
export const MANIFEST_FILE = 'manifest.json';
/** Name of the database inside a backup (restore writes it to `VIBEM_DB_PATH`). */
export const BACKUP_DB_FILE = 'vibemachine.db';
const PARTIAL_SUFFIX = '.partial';
const NAME_RE = /^vibem-backup-\d{8}T\d{6}(\d{3})?Z$/;

/** Parts of the data dir a backup copies (besides the database). */
export type BackupPart =
  'master.key' | 'tls' | 'git' | 'artifacts' | 'transcripts' | 'registry' | 'node' | 'doctor.json' | 'project_files';

export interface BackupManifestEntry {
  /** Path relative to the data dir (and to the backup). */
  path: string;
  kind: 'file' | 'dir';
  files: number;
  bytes: number;
}

export interface BackupManifest {
  /** 1: everything (older masters), 2: `parts` say what is in. */
  format: number;
  kind: 'vibemachine-backup';
  name: string;
  created_at: string;
  /** What asked for it: `manual` (API/CLI), `scheduled`, `admin` (local `vibem-master backup`). */
  trigger: string;
  vibem_version: string;
  /** Migrations applied to the backed-up database. */
  migrations: number;
  /** null: the database was left out (format 2). */
  db: { file: string; bytes: number; sha256: string } | null;
  /**
   * `included`: `master.key` is in the backup; `external`: the key came from the environment (keep it yourself);
   * `excluded`: left out on request; `none`: no key file.
   */
  vault_key: 'included' | 'external' | 'excluded' | 'none';
  /** The parts held (format 2; derived from `entries` for format 1). */
  parts?: BackupPartId[];
  /** Only these built-in git repos (format 2); null/absent = all. */
  repos?: string[] | null;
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
  parts: BackupPartId[];
  sizes: { part: BackupPartId; files: number; bytes: number }[];
  repos: string[] | null;
  sensitive: boolean;
}

/** The part a data dir path of the manifest belongs to. */
const PATH_PART: Record<string, BackupPartId> = {
  'master.key': 'vault_key',
  'doctor.json': 'database',
  tls: 'tls',
  git: 'git',
  artifacts: 'artifacts',
  transcripts: 'transcripts',
  registry: 'registry',
  node: 'node',
  project_files: 'project_files',
};

/** The parts of a manifest (format 1: the database and whatever its entries hold). */
export function manifestParts(m: BackupManifest): BackupPartId[] {
  if (m.parts) return m.parts;
  const held = new Set<BackupPartId>(m.db ? ['database'] : []);
  for (const e of m.entries) {
    const part = PATH_PART[e.path];
    if (part) held.add(part);
  }
  return BACKUP_PARTS.filter((p) => held.has(p));
}

/** Bytes and files per part of a manifest. */
export function manifestSizes(m: BackupManifest): BackupInfo['sizes'] {
  const sizes = new Map<BackupPartId, { files: number; bytes: number }>();
  if (m.db) sizes.set('database', { files: 1, bytes: m.db.bytes });
  for (const e of m.entries) {
    const part = PATH_PART[e.path];
    if (!part) continue;
    const s = sizes.get(part) ?? { files: 0, bytes: 0 };
    sizes.set(part, { files: s.files + e.files, bytes: s.bytes + e.bytes });
  }
  return manifestParts(m).map((part) => ({ part, ...(sizes.get(part) ?? { files: 0, bytes: 0 }) }));
}

/** The default selection: every part, transcripts, the registry and project files by their switches. */
export function defaultParts(opts: {
  transcripts?: boolean;
  registry?: boolean;
  project_files?: boolean;
}): BackupPartId[] {
  return BACKUP_PARTS.filter(
    (p) =>
      !(p === 'transcripts' && opts.transcripts === false) &&
      !(p === 'registry' && !opts.registry) &&
      !(p === 'project_files' && !opts.project_files),
  );
}

/**
 * The parts of `parts` a backup taken now would hold: a part without anything in the data dir (or a vault key from the
 * environment) never appears in a manifest. Same test as {@link createBackup}'s.
 */
export async function presentParts(
  dataDir: string,
  parts: readonly BackupPartId[],
  vaultKey: CreateBackupOptions['vaultKey'],
): Promise<BackupPartId[]> {
  const out: BackupPartId[] = [];
  for (const part of parts) {
    if (part === 'vault_key' && vaultKey !== 'data_dir') continue;
    let present = part === 'database';
    for (const { path } of present ? [] : partPaths(part, null)) {
      const st = await lstat(join(dataDir, path)).catch(() => null);
      present ||= !!st && (st.isDirectory() || st.isFile());
    }
    if (present) out.push(part);
  }
  return out;
}

/** Whether a backup holds all of `parts`; a pick of git repos is not the `git` part (VM-2384). */
export function holdsParts(b: Pick<BackupInfo, 'parts' | 'repos'>, parts: readonly BackupPartId[]): boolean {
  return parts.every((p) => b.parts.includes(p) && !(p === 'git' && b.repos));
}

/** The data dir paths of a part and the filter of what inside them belongs to the backup. */
interface PartPath {
  path: string;
  filter?: (rel: string, isDir: boolean) => boolean;
}

function partPaths(part: BackupPartId, repos: readonly string[] | null): PartPath[] {
  switch (part) {
    case 'database':
      return [{ path: 'doctor.json' }];
    case 'vault_key':
      return [{ path: 'master.key' }];
    case 'git': {
      if (!repos) return [{ path: 'git', filter: (rel) => !/^index-/.test(rel) }];
      // A pick of repos: those repos only (no shared token file, which belongs to every repo).
      const keep = new Set(repos.map((r) => `${r}.git`));
      return [
        {
          path: 'git',
          filter: (rel) => {
            const [top, name] = rel.split('/');
            if (top !== 'repos') return false;
            return name === undefined || keep.has(name);
          },
        },
      ];
    }
    case 'node':
      return [
        {
          path: 'node',
          // Top-level files (identity, settings) and the state subdirectories only.
          filter: (rel, isDir) => {
            const top = rel.split('/')[0] as string;
            if (!rel.includes('/')) return isDir ? NODE_STATE_DIRS.has(top) : true;
            return NODE_STATE_DIRS.has(top);
          },
        },
      ];
    case 'project_files':
      // `<project>/blobs/…`: unfinished uploads stay out.
      return [{ path: part, filter: (rel) => rel.split('/')[1] !== 'uploads' }];
    default:
      return [{ path: part }];
  }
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
  project_files?: boolean;
  /** The parts to back up (VM-1530); undefined = {@link defaultParts} of the switches above. */
  parts?: readonly BackupPartId[];
  /** The parts of a scheduled backup, for the retention (VM-2384); undefined = {@link defaultParts}. */
  scheduled?: readonly BackupPartId[];
  /** Only these built-in git repos (with `git`); undefined/null = all. */
  repos?: readonly string[] | null;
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
  const wanted = new Set(opts.parts ?? defaultParts(opts));
  const repos = wanted.has('git') && opts.repos && opts.repos.length > 0 ? [...new Set(opts.repos)].sort() : null;
  try {
    let db: BackupManifest['db'] = null;
    if (wanted.has('database')) {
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
      db = { file: BACKUP_DB_FILE, bytes: (await stat(dbFile)).size, sha256: await sha256(dbFile) };
      log(`database: ${db.bytes} bytes, ${opts.migrations} migrations`);
    } else log('database: left out');
    opts.signal?.throwIfAborted();

    const entries: BackupManifestEntry[] = [];
    const held = new Set<BackupPartId>(db ? ['database'] : []);
    const parts: { part: BackupPartId; path: string; filter?: (rel: string, isDir: boolean) => boolean }[] = [];
    for (const part of BACKUP_PARTS) {
      if (!wanted.has(part)) continue;
      if (part === 'vault_key' && opts.vaultKey !== 'data_dir') continue;
      for (const pp of partPaths(part, repos)) parts.push({ part, ...pp });
    }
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
      } else continue;
      held.add(part.part);
      const e = entries.at(-1);
      if (e?.path === part.path) log(`${part.path}: ${e.files} files, ${e.bytes} bytes`);
    }
    if (repos) {
      const missing = repos.filter((r) => !existsSync(join(partial, 'git', 'repos', `${r}.git`)));
      if (missing.length > 0) throw permanent(`no built-in git repo ${missing.join(', ')}`);
    }
    if (held.size === 0) throw permanent('nothing to back up: the chosen parts are empty here');
    const vaultKey: BackupManifest['vault_key'] =
      opts.vaultKey === 'data_dir' ? (held.has('vault_key') ? 'included' : 'excluded') : opts.vaultKey;
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      kind: 'vibemachine-backup',
      name,
      created_at: new Date(created).toISOString(),
      trigger: opts.trigger,
      vibem_version: opts.version,
      migrations: opts.migrations,
      db,
      vault_key: vaultKey,
      parts: BACKUP_PARTS.filter((p) => held.has(p)),
      repos: held.has('git') ? repos : null,
      entries,
      bytes: (db?.bytes ?? 0) + entries.reduce((n, e) => n + e.bytes, 0),
    };
    await writeFile(join(partial, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    await rename(partial, target);
    progress(95, 'retention');
    let removed: string[] = [];
    if (opts.keep) {
      const present = (p: readonly BackupPartId[]) => presentParts(dataDir, p, opts.vaultKey);
      const full = defaultParts(opts);
      const scheduled = opts.scheduled ?? full;
      removed = await pruneBackups(dir, opts.keep, {
        scheduled: await present(scheduled),
        guarded: await present(BACKUP_PARTS.filter((p) => full.includes(p) || scheduled.includes(p))),
      });
    }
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
 * Retention: keeps the newest `keep` backups that hold every `scheduled` part and, counted apart, the newest `keep`
 * others (chosen parts, VM-2384), so copies of one part never push out the ones a master is restored from. The newest
 * backup holding a `guarded` part stays too when no kept one holds it. Also removes `.partial` directories older than a
 * day (a backup that died midway; a younger one may still be written by `vibem-master backup` beside the job); returns
 * the removed names.
 */
export async function pruneBackups(
  dir: string,
  keep: number,
  parts: { scheduled: readonly BackupPartId[]; guarded: readonly BackupPartId[] },
  now = Date.now(),
): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const n of names.filter((x) => x.startsWith(BACKUP_PREFIX) && x.endsWith(PARTIAL_SUFFIX))) {
    const st = await stat(join(dir, n)).catch(() => null);
    if (st && now - st.mtimeMs > 24 * 3600_000) {
      await rm(join(dir, n), { recursive: true, force: true });
      removed.push(n);
    }
  }
  const infos = new Map((await listBackups(dir)).map((b) => [b.name, b]));
  // Newest first; one without a readable manifest holds nothing and counts with the partial ones.
  const complete = names
    .filter((n) => NAME_RE.test(n))
    .sort()
    .reverse()
    .map((name) => infos.get(name) ?? { name, parts: [], repos: null });
  const full = complete.filter((b) => holdsParts(b, parts.scheduled));
  const others = complete.filter((b) => !full.includes(b));
  const kept = new Set([...full.slice(0, keep), ...others.slice(0, keep)]);
  for (const part of parts.guarded) {
    if ([...kept].some((b) => holdsParts(b, [part]))) continue;
    const newest = complete.find((b) => holdsParts(b, [part]));
    if (newest) kept.add(newest);
  }
  for (const { name: n } of complete.filter((b) => !kept.has(b)).reverse()) {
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
      parts: manifestParts(m),
      sizes: manifestSizes(m),
      repos: m.repos ?? null,
      sensitive: m.vault_key === 'included',
    });
  }
  return out;
}

/** Whether `name` is a complete backup's name (no path tricks). */
export function isBackupName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Deletes a complete backup; false when there is none of that name. */
export async function deleteBackup(dir: string, name: string): Promise<boolean> {
  if (!NAME_RE.test(name)) return false;
  const at = join(resolve(dir), name);
  if (!existsSync(join(at, MANIFEST_FILE))) return false;
  await rm(at, { recursive: true, force: true });
  return true;
}

export interface BackupEstimateResult {
  parts: { part: BackupPartId; files: number; bytes: number; available: boolean }[];
  repos: { name: string; bytes: number }[];
}

/** What each part would take now (file sizes; the database's online copy is about its file size). */
export async function estimateBackup(opts: {
  dataDir: string;
  /** The database file (with its WAL); undefined = in-memory. */
  dbPath?: string;
  vaultKey: CreateBackupOptions['vaultKey'];
}): Promise<BackupEstimateResult> {
  const dataDir = resolve(opts.dataDir);
  const parts: BackupEstimateResult['parts'] = [];
  for (const part of BACKUP_PARTS) {
    const counts = { files: 0, bytes: 0 };
    let available = false;
    if (part === 'database' && opts.dbPath) {
      for (const suffix of ['', '-wal']) {
        const st = await stat(opts.dbPath + suffix).catch(() => null);
        if (st) counts.bytes += st.size;
      }
      counts.files = 1;
      available = true;
    }
    if (part !== 'vault_key' || opts.vaultKey === 'data_dir') {
      for (const pp of partPaths(part, null)) {
        const st = await lstat(join(dataDir, pp.path)).catch(() => null);
        if (!st) continue;
        if (st.isFile()) {
          counts.files += 1;
          counts.bytes += st.size;
          available = true;
        } else if (st.isDirectory()) {
          await sizeTree(join(dataDir, pp.path), '', pp.filter, counts);
          available = available || counts.files > 0;
        }
      }
    }
    parts.push({ part, ...counts, available });
  }
  const repos: BackupEstimateResult['repos'] = [];
  const reposDir = join(dataDir, 'git', 'repos');
  for (const e of (await readdir(reposDir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!e.isDirectory() || !e.name.endsWith('.git')) continue;
    const counts = { files: 0, bytes: 0 };
    await sizeTree(join(reposDir, e.name), '', undefined, counts);
    repos.push({ name: e.name.slice(0, -'.git'.length), bytes: counts.bytes });
  }
  return { parts, repos };
}

async function sizeTree(
  dir: string,
  rel: string,
  filter: ((rel: string, isDir: boolean) => boolean) | undefined,
  counts: { files: number; bytes: number },
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (filter && !filter(r, e.isDirectory())) continue;
    if (e.isDirectory()) await sizeTree(join(dir, e.name), r, filter, counts);
    else if (e.isFile()) {
      const st = await stat(join(dir, e.name)).catch(() => null);
      if (!st) continue;
      counts.files += 1;
      counts.bytes += st.size;
    }
  }
}

export async function readManifest(backupDir: string): Promise<BackupManifest> {
  const raw = await readFile(join(backupDir, MANIFEST_FILE), 'utf8').catch(() => {
    throw new Error(`${backupDir} is not a VibeMachine backup (no ${MANIFEST_FILE})`);
  });
  const m = JSON.parse(raw) as Partial<BackupManifest>;
  if (
    m.kind !== 'vibemachine-backup' ||
    typeof m.format !== 'number' ||
    (!m.db && !(m.format >= 2 && m.db === null)) ||
    !Array.isArray(m.entries)
  )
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
  /** Parts the backup does not hold (VM-1530): they stay as they are in the data dir. */
  missing: BackupPartId[];
  /** What the missing parts mean for the restored master. */
  warnings: string[];
}

/** The data dir paths a manifest's entries restore (a pick of git repos: each repo's dir). */
function restorePaths(manifest: BackupManifest): string[] {
  return manifest.entries.flatMap((e) =>
    e.path === 'git' && manifest.repos ? manifest.repos.map((r) => `git/repos/${r}.git`) : [e.path],
  );
}

/** Whether a data dir already holds master state (a database or one of the backed-up parts). */
export function existingState(dataDir: string, dbPath: string, manifest?: BackupManifest): string[] {
  // Format 2 says what it holds: only those parts can clash. Older backups held everything.
  const partial = manifest !== undefined && manifest.format >= 2;
  const parts = new Set(
    partial
      ? restorePaths(manifest)
      : ['master.key', 'tls', 'git', 'artifacts', 'transcripts', ...(manifest?.entries ?? []).map((e) => e.path)],
  );
  const found = [...parts].filter(
    (p) => existsSync(join(dataDir, p)) && !(p === 'transcripts' && isEmptyDir(join(dataDir, p))),
  );
  if (existsSync(dbPath) && (!partial || manifest.db)) found.unshift(basename(dbPath));
  return found;
}

/** What a backup lacking `missing` means after a restore. */
function restoreWarnings(manifest: BackupManifest, missing: readonly BackupPartId[]): string[] {
  const out: string[] = [];
  if (missing.includes('database'))
    out.push('the backup holds no database: the current one stays, and may not match the restored parts');
  if (manifest.vault_key === 'excluded')
    out.push(
      "the backup holds no vault key: the restored database's secrets open only with the key they were written " +
        "with (this data dir's master.key if it is the same master)",
    );
  if (manifest.vault_key === 'external')
    out.push('the backup holds no vault key: start the master with the same VIBEM_MASTER_KEY / VIBEM_MASTER_KEY_FILE');
  if (manifest.repos) out.push(`only the built-in git repos ${manifest.repos.join(', ')} are in the backup`);
  const rest = missing.filter((p) => p !== 'database' && p !== 'vault_key');
  if (rest.length > 0) out.push(`not in the backup, kept as they are: ${rest.join(', ')}`);
  return out;
}

/**
 * Restores a backup into `dataDir` (the master must be stopped — the caller holds its lock). Checks the database's
 * checksum and integrity before anything in the data dir changes. Restores exactly the backup's parts (VM-1530).
 */
export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const from = resolve(opts.from);
  const dataDir = resolve(opts.dataDir);
  const dbPath = resolve(opts.dbPath);
  const manifest = await readManifest(from);
  const dbSrc = manifest.db ? join(from, manifest.db.file) : null;
  if (manifest.db && dbSrc) {
    if ((await sha256(dbSrc)) !== manifest.db.sha256)
      throw new Error(`${dbSrc} does not match its checksum in the manifest: the backup is damaged`);
    const check = new Database(dbSrc, { readonly: true, fileMustExist: true });
    try {
      const result = check.pragma('integrity_check', { simple: true });
      if (result !== 'ok') throw new Error(`the backed-up database fails its integrity check: ${String(result)}`);
    } finally {
      check.close();
    }
  }
  for (const e of manifest.entries) {
    if (e.path.includes('..') || e.path.startsWith('/')) throw new Error(`bad entry ${e.path} in the manifest`);
    if (!existsSync(join(from, e.path))) throw new Error(`${e.path} is listed in the manifest but missing`);
  }
  for (const r of manifest.repos ?? []) {
    if (r.includes('/') || r.includes('..')) throw new Error(`bad repo ${r} in the manifest`);
    if (!existsSync(join(from, 'git', 'repos', `${r}.git`))) throw new Error(`repo ${r} is listed but missing`);
  }
  const parts = manifestParts(manifest);
  const missing = BACKUP_PARTS.filter((p) => !parts.includes(p));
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
    if (manifest.db) {
      for (const suffix of ['', '-wal', '-shm']) {
        const f = dbPath + suffix;
        if (existsSync(f)) await rename(f, join(movedAside, basename(f)));
      }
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
      } else {
        await mkdir(dirname(join(movedAside, p)), { recursive: true, mode: 0o700 });
        await rename(at, join(movedAside, p));
      }
    }
    log(`current state moved to ${movedAside}`);
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const restored: string[] = [];
  if (manifest.db && dbSrc) {
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const tmp = `${dbPath}.restoring`;
    await copyFile(dbSrc, tmp);
    await chmod(tmp, 0o600);
    await rename(tmp, dbPath);
    restored.push(basename(dbPath));
    log(`database restored to ${dbPath} (${manifest.migrations} migrations; newer ones apply at the next start)`);
  }
  for (const e of manifest.entries) {
    const src = join(from, e.path);
    const dst = join(dataDir, e.path);
    if (e.path === 'git' && manifest.repos) {
      // A pick of repos: each one replaces its own dir; the other repos (and the token file) stay.
      for (const r of manifest.repos) {
        const rel = `git/repos/${r}.git`;
        await rm(join(dataDir, rel), { recursive: true, force: true });
        await copyTree(join(from, rel), join(dataDir, rel), '', undefined, { files: 0, bytes: 0 });
        restored.push(rel);
      }
      log(`git: ${manifest.repos.length} repos restored`);
      continue;
    }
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
  const warnings = restoreWarnings(manifest, missing);
  for (const w of warnings) log(`warning: ${w}`);
  return { manifest, moved_aside: movedAside, restored, missing, warnings };
}

/**
 * Copies a directory tree (files, dirs, symlinks; other types skipped). In every directory an `objects` entry goes
 * last (git: refs before objects), a repo's `lfs` just before it (VM-2901: its contents come before the ref that needs
 * them). Files that vanish during the copy are skipped (retention, git repacks).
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
  const late = (name: string) => (name === 'objects' ? 2 : name === 'lfs' ? 1 : 0);
  entries.sort((a, b) => late(a.name) - late(b.name) || a.name.localeCompare(b.name));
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

/** A failure a retry cannot fix (the job service fails the job at once, VM-1547). */
function permanent(message: string): Error {
  return Object.assign(new Error(message), { permanent: true });
}
