/**
 * The real facts behind the self-test checks (task VM-121): the filesystem, the SQLite database and the internal TLS
 * certificates. Shared by the master's `DoctorService` and the local `vibem-master doctor` (task VM-122), which runs
 * the file, database and TLS checks with the master stopped.
 */
import { X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { AutomationExecution, Automation } from '@vibem/shared';
import { migrationState } from '../db/database.js';
import type { DoctorDeps, DoctorFs } from './checks.js';

export const nodeFs: DoctorFs = {
  statfs(path) {
    const s = statfsSync(path);
    return { total_bytes: s.blocks * s.bsize, free_bytes: s.bavail * s.bsize };
  },
  stat(path) {
    try {
      const s = statSync(path);
      return { mode: s.mode, uid: s.uid };
    } catch {
      return null;
    }
  },
  list(dir) {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => ({ name: e.name, mtime_ms: statSync(join(dir, e.name)).mtimeMs }));
    } catch {
      return [];
    }
  },
};

/** `PRAGMA quick_check` and the migration counts of an open database. */
export function sqliteFacts(sqlite: Database.Database): NonNullable<DoctorDeps['db']> {
  return {
    integrity: () => {
      const rows = sqlite.prepare('PRAGMA quick_check').all() as Record<string, string>[];
      return rows.map((r) => Object.values(r)[0]).join('; ') || 'no answer';
    },
    migrations: () => migrationState(sqlite),
  };
}

/** Expiry of the CA and server certificates in `<data dir>/tls` (or the given PEMs). */
export function tlsCerts(material: { caCert: string; serverCert: string }): { name: string; not_after: string }[] {
  return [
    { name: 'ca', pem: material.caCert },
    { name: 'server', pem: material.serverCert },
  ]
    .filter((c) => c.pem)
    .map((c) => ({ name: c.name, not_after: new Date(new X509Certificate(c.pem).validTo).toISOString() }));
}

/** The certificates on disk (`ca.crt`, `server.crt` in the TLS dir), for the local doctor. */
export function tlsCertsInDir(dir: string): { name: string; not_after: string }[] {
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  return tlsCerts({ caCert: read('ca.crt'), serverCert: read('server.crt') });
}

/** Enabled automations whose newest executions failed, with how many in a row. */
export function automationFailures(
  automations: Automation[],
  executions: (id: string) => AutomationExecution[],
): { name: string; failures: number; last_error: string | null }[] {
  const out: { name: string; failures: number; last_error: string | null }[] = [];
  for (const a of automations) {
    if (!a.enabled) continue;
    const recent = executions(a.id).filter((e) => e.status !== 'skipped');
    let failures = 0;
    while (failures < recent.length && recent[failures]!.status === 'failed') failures++;
    if (failures) out.push({ name: a.name, failures, last_error: recent[0]!.error });
  }
  return out;
}
