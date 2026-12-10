import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, VERSION, type ConfigOverrides } from '@vibem/shared';
import { argon2idHasher, type PasswordHasher } from './auth/password.js';
import { TokenService } from './auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';
import { migrationState } from './db/database.js';
import { loadEnv } from './env.js';
import { runLocalDoctor } from './doctor/local.js';
import { HttpError } from './errors.js';
import { BackupService } from './backups/service.js';
import { manifestParts, restoreBackup } from './backups/snapshot.js';
import { MasterLock } from './lock.js';
import Database from 'better-sqlite3';
import {
  DATA_MIGRATIONS,
  dataMigrationRecords,
  dryRunDataMigrations,
  formatDryRun,
  pendingDataMigrations,
  retryDataMigration,
  rollbackDataMigration,
  type DataMigration,
} from './db/data-migrations.js';

/** Actor recorded in the activity log for local admin commands (`docker exec … vibem-master …`). */
export const ADMIN_ACTOR = 'admin:local';

export const ADMIN_COMMANDS = ['reset-password', 'token', 'doctor', 'backup', 'restore', 'migrate'] as const;

export interface AdminIo {
  /** Whole stdin (the new password is its first line). */
  readStdin: () => Promise<string>;
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

export interface AdminDeps {
  /** Opens the master database without migrating (tests pass an in-memory one). */
  openDb?: (env: NodeJS.ProcessEnv) => MasterDatabase;
  hasher?: PasswordHasher;
  /** The data migrations of this build (tests pass their own). */
  dataMigrations?: readonly DataMigration[];
}

const USAGE = `usage (local admin, run inside the master container: docker exec -i <container> vibem-master …):
  vibem-master reset-password [--keep-sessions]
      Sets a new owner password read from stdin (first line). Signs out every browser session unless
      --keep-sessions. Works without the old password; recorded in the activity log as ${ADMIN_ACTOR}.
  vibem-master token create [--name NAME] [--scope owner] [--expires-at ISO]
      Creates an API token and prints its secret once (stdout). Default name "admin@local", scope "owner".
  vibem-master doctor [--fix] [--json]
      Self-test of the data dir without a running master: disk, backups, permissions, the database (read-only:
      integrity, migrations, stored nodes and accounts) and TLS certificates. Exit 1 when a check fails.
      --fix applies the safe local fixes (data dir permissions), lists the rest with their hints and checks again.
  vibem-master backup [--to DIR]
      Writes a backup now (database online backup, vault key when in the data dir, internal TLS, built-in git repos,
      artifacts, transcripts, the in-process node's settings) to DIR, default the configured backups.path or
      <data dir>/backups; safe next to a running master. Prints the backup's path.
  vibem-master restore <backup dir> [--force]
      Restores a backup into the data dir (VIBEM_DATA_DIR / VIBEM_DB_PATH). The master must be stopped. Refuses a
      data dir that already holds state unless --force, which moves that state to <data dir>/pre-restore-<time>/.
      Start the master afterwards: pending migrations apply as usual.
  vibem-master migrate [status]
      Data migrations (task VM-858): which ran (with the backup taken before infrastructure ones), which are pending
      and which were rolled back.
  vibem-master migrate --dry-run [--db FILE]
      Runs the pending data migrations on a copy of the database (default the configured one; --db a copy of the
      production database) and prints the records they would add, remove and change. Nothing is written.
  vibem-master migrate rollback <id>
      The master must be stopped. Restores the backup taken before migration <id> (the current state moves to
      <data dir>/pre-restore-<time>/) and holds the migration so the next start does not apply it again.
  vibem-master migrate retry <id>
      Releases a rolled-back migration: the next start applies it again, with a new backup first.`;

export function isAdminCommand(arg: string | undefined): boolean {
  return arg === '--help' || arg === 'help' || (ADMIN_COMMANDS as readonly string[]).includes(arg ?? '');
}

/**
 * What `vibem-master [arg]` does (task 275): no argument starts the master, an admin command runs it, anything else
 * is a typo that must not start a second master (it would only fail on the data-dir lock).
 */
export function masterInvocation(arg: string | undefined): 'serve' | 'admin' | 'unknown' {
  if (arg === undefined) return 'serve';
  return isAdminCommand(arg) ? 'admin' : 'unknown';
}

/** The message and usage for an unknown first argument (exit 64). */
export function unknownCommandMessage(arg: string): string {
  return `vibem-master: unknown command "${arg}"\n${USAGE}`;
}

/**
 * Local admin commands of the master binary (task 264): they open the master's database directly — next to a running
 * master (SQLite WAL + busy timeout), without taking the single-master lock and **without migrating**: a schema that
 * differs from this binary's migrations is refused, so a newer image never migrates a database under an older master.
 * Access control is the container/host boundary: whoever can `docker exec` into the master already owns its data.
 * Returns the process exit code.
 */
export async function runAdmin(argv: string[], io: AdminIo, deps: AdminDeps = {}): Promise<number> {
  const [command, ...rest] = argv;
  if (command === '--help' || command === 'help') {
    io.out(USAGE);
    return 0;
  }
  let db: MasterDatabase | undefined;
  try {
    if (command === 'doctor') {
      const unknown = rest.find((a) => a !== '--json' && a !== '--fix');
      if (unknown) {
        io.err(`error: unknown option ${unknown}\n${USAGE}`);
        return 64;
      }
      return (await runLocalDoctor(rest, { out: io.out, env: io.env })).code;
    }
    if (command === 'backup') {
      const { values } = parseArgs({ args: rest, options: { to: { type: 'string' } }, strict: true });
      db = (deps.openDb ?? openAdminDb)(io.env);
      const env = loadEnv(io.env);
      const database = db;
      const service = new BackupService({
        dataDir: env.dataDir,
        sqlite: database.sqlite,
        globalConfig: () => database.repos.config.get()?.data as ConfigOverrides | undefined,
        vaultKey:
          env.masterKey || env.masterKeyFile
            ? 'external'
            : existsSync(join(env.dataDir, 'master.key'))
              ? 'data_dir'
              : 'none',
        version: VERSION,
      });
      const result = await service.runner(values.to ? { dir: values.to } : {})({
        job: undefined as never,
        params: { trigger: 'admin', full: true },
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: (line) => io.err(line),
      });
      io.out(String((result as { path: string }).path));
      return 0;
    }
    if (command === 'restore') {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { force: { type: 'boolean' } },
        allowPositionals: true,
        strict: true,
      });
      if (positionals.length !== 1) {
        io.err(`error: restore needs exactly one backup directory\n${USAGE}`);
        return 64;
      }
      const env = loadEnv(io.env);
      if (env.dbPath === ':memory:') throw new Error('VIBEM_DB_PATH is :memory:; there is nothing to restore into');
      return await whileStopped(env, io.env, async () => {
        const result = await restoreBackup({
          from: positionals[0] as string,
          dataDir: env.dataDir,
          dbPath: env.dbPath,
          force: values.force === true,
          log: (line) => io.err(line),
        });
        if (result.manifest.vault_key === 'external' && !env.masterKey && !env.masterKeyFile)
          io.err('warning: VIBEM_MASTER_KEY / VIBEM_MASTER_KEY_FILE is not set here; secrets need the original key');
        if (result.missing.length > 0) io.err(`the backup holds only: ${manifestParts(result.manifest).join(', ')}`);
        io.out(
          `restored ${result.manifest.name} (${result.restored.join(', ')}) into ${env.dataDir}; start the master now`,
        );
        return 0;
      });
    }
    if (command === 'migrate') {
      const migrations = deps.dataMigrations ?? DATA_MIGRATIONS;
      const { values, positionals } = parseArgs({
        args: rest,
        options: { 'dry-run': { type: 'boolean' }, db: { type: 'string' } },
        allowPositionals: true,
        strict: true,
      });
      const [sub = 'status', id, ...extra] = positionals;
      if (extra.length > 0 || (values.db && !values['dry-run'])) {
        io.err(USAGE);
        return 64;
      }
      if (values['dry-run']) {
        if (positionals.length > 0) {
          io.err(USAGE);
          return 64;
        }
        const env = loadEnv(io.env);
        const file = values.db ?? env.dbPath;
        if (file === ':memory:' || !existsSync(file)) throw new Error(`no database at ${file}`);
        const source = new Database(file, { readonly: true, fileMustExist: true });
        try {
          for (const line of formatDryRun(await dryRunDataMigrations(source, migrations))) io.out(line);
        } finally {
          source.close();
        }
        return 0;
      }
      if (sub === 'status' && id === undefined) {
        db = (deps.openDb ?? openAdminDb)(io.env);
        for (const r of dataMigrationRecords(db.sqlite)) {
          io.out(
            `${r.id}  ${r.status}${r.infrastructure ? '  infrastructure' : ''}  ${r.applied_at}` +
              `${r.backup ? `  backup ${r.backup}` : ''}${r.rolled_back_at ? `  rolled back ${r.rolled_back_at}` : ''}`,
          );
        }
        for (const m of pendingDataMigrations(db.sqlite, migrations)) {
          io.out(`${m.id}  pending${m.infrastructure ? '  infrastructure' : ''}  ${m.title}`);
        }
        return 0;
      }
      if (sub === 'retry' && id) {
        db = (deps.openDb ?? openAdminDb)(io.env);
        if (!retryDataMigration(db.sqlite, id)) throw new Error(`data migration ${id} is not rolled back`);
        io.out(`${id} released: the next start applies it again (with a backup first)`);
        return 0;
      }
      if (sub === 'rollback' && id) {
        const env = loadEnv(io.env);
        if (env.dbPath === ':memory:') throw new Error('VIBEM_DB_PATH is :memory:; there is nothing to roll back');
        // Before the locks (they create the data dir) and before anything opens the file (VM-984).
        if (!existsSync(env.dbPath)) throw noDatabase(env.dbPath);
        return await whileStopped(env, io.env, async () => {
          const from = await rollbackDataMigration(id, {
            dataDir: env.dataDir,
            dbPath: env.dbPath,
            log: (line) => io.err(line),
          });
          io.out(`rolled back ${id}: restored ${from}; it stays held until vibem-master migrate retry ${id}`);
          return 0;
        });
      }
      io.err(USAGE);
      return 64;
    }
    if (command === 'reset-password') {
      const { values } = parseArgs({ args: rest, options: { 'keep-sessions': { type: 'boolean' } }, strict: true });
      const password = firstLine(await io.readStdin());
      if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
        io.err(
          `the password (first line of stdin) must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters long`,
        );
        return 64;
      }
      const hash = await (deps.hasher ?? argon2idHasher).hash(password);
      db = (deps.openDb ?? openAdminDb)(io.env);
      const repos = db.repos;
      const signedOut = db.transaction(() => {
        const hadPassword = repos.owner.get() !== undefined;
        repos.owner.setPassword(hash);
        const n = values['keep-sessions'] ? 0 : repos.sessions.deleteAll();
        repos.events.append({
          type: 'auth.password_reset',
          actor: ADMIN_ACTOR,
          summary: hadPassword
            ? `owner password reset locally${n > 0 ? ` (${n} session${n === 1 ? '' : 's'} signed out)` : ''}`
            : 'owner password set locally (first-run setup skipped)',
          data: { sessions_signed_out: n, initial: !hadPassword },
        });
        return n;
      });
      io.out(`owner password reset; ${signedOut} browser session${signedOut === 1 ? '' : 's'} signed out`);
      return 0;
    }
    if (command === 'token') {
      const [sub, ...opts] = rest;
      if (sub !== 'create') {
        io.err(USAGE);
        return 64;
      }
      const { values } = parseArgs({
        args: opts,
        options: { name: { type: 'string' }, scope: { type: 'string' }, 'expires-at': { type: 'string' } },
        strict: true,
      });
      db = (deps.openDb ?? openAdminDb)(io.env);
      const repos = db.repos;
      const tokens = new TokenService({ repos });
      const created = db.transaction(() => {
        const c = tokens.create({
          name: values.name ?? 'admin@local',
          scope: values.scope ?? 'owner',
          ...(values['expires-at'] ? { expires_at: values['expires-at'] } : {}),
        });
        const { id, name, scope } = c.token;
        repos.events.append({
          type: 'token.created',
          actor: ADMIN_ACTOR,
          summary: `API token "${name}" created locally (${scope})`,
          data: { id, name, scope },
        });
        return c;
      });
      io.err(`created token ${created.token.id} "${created.token.name}" (${created.token.scope}); secret on stdout:`);
      io.out(created.secret);
      return 0;
    }
    io.err(USAGE);
    return 64;
  } catch (err) {
    if (err instanceof HttpError) io.err(`error: ${err.message}`);
    else if (err instanceof TypeError && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS')) {
      io.err(`error: ${err.message}\n${USAGE}`);
      return 64;
    } else io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db?.close();
  }
}

const noDatabase = (path: string) => new Error(`no master database at ${path} (check VIBEM_DATA_DIR / VIBEM_DB_PATH)`);

/** Opens the configured master database without migrations; refuses a schema this binary does not match. */
export function openAdminDb(processEnv: NodeJS.ProcessEnv): MasterDatabase {
  const env = loadEnv(processEnv);
  if (env.dbPath === ':memory:') throw new Error('VIBEM_DB_PATH is :memory:; there is no database to administer');
  if (!existsSync(env.dbPath)) throw noDatabase(env.dbPath);
  const db = createMasterDatabase({ path: env.dbPath, migrate: false });
  const { applied, known, pending, unknown } = migrationState(db.sqlite);
  if (pending.length > 0 || unknown > 0) {
    db.close();
    throw new Error(
      `database schema (${applied + unknown} migrations) does not match this master (${known}); ` +
        'run the admin command with the image that serves this database',
    );
  }
  return db;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? '';
}

/**
 * Runs `fn` with the master's locks held (restore, rollback): the master must be stopped. A lock left by a master that
 * died in another container goes stale after 30 s, so this waits like a starting master (VIBEM_MASTER_LOCK_WAIT_MS).
 */
async function whileStopped<T>(
  env: ReturnType<typeof loadEnv>,
  processEnv: NodeJS.ProcessEnv,
  fn: () => Promise<T>,
): Promise<T> {
  const wait = Number(processEnv.VIBEM_MASTER_LOCK_WAIT_MS);
  const waitMs = processEnv.VIBEM_MASTER_LOCK_WAIT_MS && Number.isFinite(wait) && wait >= 0 ? wait : undefined;
  mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(env.dbPath), { recursive: true, mode: 0o700 });
  const locks: MasterLock[] = [];
  try {
    for (const file of [
      join(env.dataDir, 'master.lock'),
      join(realpathSync(dirname(env.dbPath)), `${basename(env.dbPath)}.lock`),
    ]) {
      const lock = new MasterLock({ file, ...(waitMs !== undefined ? { waitMs } : {}) });
      await lock.acquire();
      locks.push(lock);
    }
    return await fn();
  } finally {
    for (const lock of locks) lock.release();
  }
}
