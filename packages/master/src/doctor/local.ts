/**
 * `vibem-master doctor` (SPEC §17.37, task VM-122): the self-test without a running master — for when the master
 * itself is down (no API, a broken or locked database). It reads the data dir directly: disk space, backups,
 * permissions, the database file (opened read-only: integrity, migrations, then nodes and accounts as last stored)
 * and the TLS certificates. Never migrates, never takes the master lock, writes nothing — except `--fix` (task VM-30,
 * the fallback of "Diagnose with controller" when the master cannot start a session): it applies the local fixes that
 * are safe without the master (data dir permissions: `go-rwx` on the data dir, the database and `secrets/`, `tls/`,
 * `backups/` recursively; symlinks are not followed), lists what it cannot fix with each hint, and runs the checks
 * again.
 */
import { chmodSync, existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { VERSION, type DoctorCheck, type DoctorReport, type DoctorStatus } from '@vibem/shared';
import { doctorCheckLines, doctorSummary } from '@vibem/shared/light';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrationState } from '../db/database.js';
import { createIdGenerator } from '../db/ids.js';
import { accountRepository } from '../db/repositories/accounts.js';
import type { RepoContext } from '../db/repositories/context.js';
import { nodeRepository } from '../db/repositories/nodes.js';
import * as schema from '../db/schema.js';
import { loadEnv } from '../env.js';
import { runChecks, type DoctorCheckDef, type DoctorDeps } from './checks.js';
import { nodeFs, sqliteFacts, tlsCertsInDir } from './live.js';

export interface LocalDoctorIo {
  out: (line: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => number;
}

/** The database file cannot be used at all (missing, not a database): a fail of its own. */
function databaseUnusable(dbPath: string, error: string): DoctorCheckDef {
  return {
    id: 'db',
    title: 'Database and migrations',
    run: () => [
      {
        id: 'db',
        title: 'Database and migrations',
        status: 'fail',
        detail: `${dbPath}: ${error}`,
        fix: existsSync(dbPath)
          ? 'Stop the master and restore the newest backup (`vibem-master restore <data dir>/backups/vibem-backup-… --force`), ' +
            'or salvage it with `sqlite3 vibemachine.db ".recover"`.'
          : 'Check VIBEM_DATA_DIR / VIBEM_DB_PATH point at the master data dir; restore the database from a backup if it was lost.',
      },
    ],
  };
}

/** Removes group/other access below `path` (no symlinks followed); returns the paths changed. */
export function privatize(path: string, recursive: boolean): string[] {
  const changed: string[] = [];
  const walk = (p: string, depth: number) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.mode & 0o077) {
      chmodSync(p, st.mode & 0o700);
      changed.push(p);
    }
    if (recursive && st.isDirectory() && depth < 20) for (const name of readdirSync(p)) walk(join(p, name), depth + 1);
  };
  walk(path, 0);
  return changed;
}

/** `vibem-master doctor --fix`: the safe local fixes, then the checks again (their report and exit code). */
async function fixLocally(args: string[], io: LocalDoctorIo): Promise<{ code: number; report: DoctorReport }> {
  const rest = args.filter((a) => a !== '--fix');
  const first = await runLocalDoctor([...rest.filter((a) => a !== '--json'), '--quiet'], io);
  const env = loadEnv(io.env);
  const lines: string[] = [];
  for (const c of first.report.checks.filter((x) => x.status !== 'ok')) {
    if (c.id === 'permissions') {
      const changed = [
        ...privatize(env.dataDir, false),
        ...(env.dbPath !== ':memory:' && existsSync(env.dbPath) ? privatize(env.dbPath, false) : []),
        ...['secrets', 'tls', 'backups'].flatMap((d) => privatize(join(env.dataDir, d), true)),
      ];
      const owner = process.getuid?.();
      const foreign = owner !== undefined && statSync(env.dataDir).uid !== owner;
      lines.push(
        `fixed: ${c.title}: removed group/other access from ${changed.length} path${changed.length === 1 ? '' : 's'}${foreign ? ' (ownership needs root: run the chown of the hint)' : ''}`,
      );
    } else {
      lines.push(`not fixable here: ${c.title}${c.node_name ? ` (${c.node_name})` : ''} — ${c.fix ?? c.detail}`);
    }
  }
  if (!rest.includes('--json')) {
    io.out(lines.length ? lines.join('\n') : 'nothing to fix');
    io.out('');
  }
  return runLocalDoctor(rest, io);
}

/** Runs the local checks; returns the report (also printed unless `--json` prints it as JSON) and the exit code. */
export async function runLocalDoctor(
  args: string[],
  io: LocalDoctorIo,
): Promise<{ code: number; report: DoctorReport }> {
  if (args.includes('--fix')) return fixLocally(args, io);
  const json = args.includes('--json');
  const quiet = args.includes('--quiet');
  const now = io.now ?? Date.now;
  const env = loadEnv(io.env);
  const dbPath = env.dbPath === ':memory:' ? null : env.dbPath;
  const started = now();
  const deps: DoctorDeps = {
    now,
    version: VERSION,
    dataDir: env.dataDir,
    dbPath,
    fs: nodeFs,
    uid: process.getuid?.() ?? null,
  };
  const tlsDir = join(env.dataDir, 'tls');
  if (existsSync(join(tlsDir, 'ca.crt'))) deps.certs = () => tlsCertsInDir(tlsDir);
  let sqlite: Database.Database | undefined;
  let unusable: DoctorCheckDef | undefined;
  if (dbPath) {
    try {
      if (!existsSync(dbPath)) throw new Error('no database file');
      sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
      sqlite.pragma('busy_timeout = 5000');
      deps.db = sqliteFacts(sqlite);
      // The stored nodes and accounts, when the schema matches this binary (read through the repositories).
      const { pending, unknown } = migrationState(sqlite);
      if (pending.length === 0 && unknown === 0 && deps.db.integrity() === 'ok') {
        const ctx: RepoContext = {
          db: drizzle({ client: sqlite, schema }),
          newId: createIdGenerator(now),
          now: () => new Date(now()).toISOString(),
          actor: () => 'admin:local',
        };
        const nodes = nodeRepository(ctx);
        const accounts = accountRepository(ctx);
        deps.nodes = () => nodes.list();
        deps.clockSkew = (n) => n.last_heartbeat?.clock_skew_ms ?? null;
        deps.accounts = () => accounts.list();
      }
    } catch (err) {
      unusable = databaseUnusable(dbPath, err instanceof Error ? err.message : String(err));
      delete deps.db;
    }
  }
  try {
    const checks: DoctorCheck[] = [...(unusable ? await runChecks(deps, [unusable]) : []), ...(await runChecks(deps))];
    const counts = { ok: 0, warn: 0, fail: 0 };
    let status: DoctorStatus = 'ok';
    for (const c of checks) {
      counts[c.status]++;
      if (c.status === 'fail' || (c.status === 'warn' && status === 'ok')) status = c.status;
    }
    const report: DoctorReport = {
      trigger: 'manual',
      vibem_version: VERSION,
      started_at: new Date(started).toISOString(),
      finished_at: new Date(now()).toISOString(),
      status,
      counts,
      checks,
    };
    if (quiet) return { code: status === 'fail' ? 1 : 0, report };
    if (json) io.out(JSON.stringify(report, null, 2));
    else {
      io.out(`local self-test of ${env.dataDir} (the master's own view: vibem doctor)`);
      for (const line of doctorCheckLines(checks)) io.out(line);
      io.out(doctorSummary(report));
    }
    return { code: status === 'fail' ? 1 : 0, report };
  } finally {
    sqlite?.close();
  }
}
