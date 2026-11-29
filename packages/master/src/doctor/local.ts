/**
 * `vibem-master doctor` (SPEC §17.37, task VM-122): the self-test without a running master — for when the master
 * itself is down (no API, a broken or locked database). It reads the data dir directly: disk space, backups,
 * permissions, the database file (opened read-only: integrity, migrations, then nodes and accounts as last stored)
 * and the TLS certificates. Never migrates, never takes the master lock, writes nothing.
 */
import { existsSync } from 'node:fs';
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
          ? 'Restore the newest copy from <data dir>/backups (stop the master first), or salvage it with `sqlite3 vibemachine.db ".recover"`.'
          : 'Check VIBEM_DATA_DIR / VIBEM_DB_PATH point at the master data dir; restore the database from a backup if it was lost.',
      },
    ],
  };
}

/** Runs the local checks; returns the report (also printed unless `--json` prints it as JSON) and the exit code. */
export async function runLocalDoctor(
  args: string[],
  io: LocalDoctorIo,
): Promise<{ code: number; report: DoctorReport }> {
  const json = args.includes('--json');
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
      const { applied, known } = migrationState(sqlite);
      if (applied === known && deps.db.integrity() === 'ok') {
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
