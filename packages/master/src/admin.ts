import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@vibem/shared';
import { argon2idHasher, type PasswordHasher } from './auth/password.js';
import { TokenService } from './auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';
import { migrationState } from './db/database.js';
import { loadEnv } from './env.js';
import { runLocalDoctor } from './doctor/local.js';
import { HttpError } from './errors.js';

/** Actor recorded in the activity log for local admin commands (`docker exec … vibem-master …`). */
export const ADMIN_ACTOR = 'admin:local';

export const ADMIN_COMMANDS = ['reset-password', 'token', 'doctor'] as const;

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
      --fix applies the safe local fixes (data dir permissions), lists the rest with their hints and checks again.`;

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

/** Opens the configured master database without migrations; refuses a schema this binary does not match. */
export function openAdminDb(processEnv: NodeJS.ProcessEnv): MasterDatabase {
  const env = loadEnv(processEnv);
  if (env.dbPath === ':memory:') throw new Error('VIBEM_DB_PATH is :memory:; there is no database to administer');
  if (!existsSync(env.dbPath))
    throw new Error(`no master database at ${env.dbPath} (check VIBEM_DATA_DIR / VIBEM_DB_PATH)`);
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
