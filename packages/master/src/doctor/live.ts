/**
 * The real facts behind the self-test checks (task VM-121): the filesystem, the SQLite database and the internal TLS
 * certificates. Shared by the master's `DoctorService` and the local `vibem-master doctor` (task VM-122), which runs
 * the file, database and TLS checks with the master stopped.
 */
import { X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Automation, AutomationExecution, Deployment, Environment, Job } from '@vibem/shared';
import { migrationState } from '../db/database.js';
import type { DoctorDeps, DoctorFs, EnvironmentHealthFact } from './checks.js';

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
        .filter((e) => e.isFile() || e.isDirectory())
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

/**
 * Probes the health URL of every environment that has one and was deployed successfully at least once (VM-164; a
 * never-deployed one has nothing to answer). An environment with a queued or running deployment is `deploying`.
 * Each GET has `timeoutMs`; they run in parallel.
 */
export async function environmentHealthFacts(
  envs: readonly (Pick<Environment, 'id' | 'name' | 'health'> & { project: string })[],
  deployments: (environmentId: string) => readonly Pick<Deployment, 'status'>[],
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<EnvironmentHealthFact[]> {
  // Only a URL the master itself checks (node checks of VM-258 run with the deployment).
  const checked = envs.filter((e) => e.health?.url && deployments(e.id).some((d) => d.status === 'succeeded'));
  return Promise.all(
    checked.map(async (e): Promise<EnvironmentHealthFact> => {
      const url = e.health!.url!;
      const expect_status = e.health!.expect_status;
      const base = { id: e.id, project: e.project, name: e.name, url };
      const active = deployments(e.id).some((d) => d.status === 'queued' || d.status === 'running');
      if (active) return { ...base, state: 'deploying', detail: 'deployment in progress' };
      const want = expect_status ?? 200;
      try {
        const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
        await res.body?.cancel().catch(() => undefined);
        return res.status === want
          ? { ...base, state: 'ok', detail: `HTTP ${res.status}` }
          : { ...base, state: 'bad', detail: `HTTP ${res.status} (expected ${want})` };
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.name === 'TimeoutError'
              ? `no answer within ${timeoutMs / 1000} s`
              : err.message
            : String(err);
        return { ...base, state: 'bad', detail: msg };
      }
    }),
  );
}

/** The master job queue as the jobs check reads it (VM-164): runnable queued master jobs and running ones. */
export function jobQueueFacts(
  jobs: readonly Pick<Job, 'id' | 'kind' | 'status' | 'runs_on' | 'created_at' | 'next_attempt_at'>[],
  now: number,
): { queued: { id: string; kind: string; age_ms: number }[]; running: number } {
  const master = jobs.filter((j) => j.runs_on === 'master');
  const queued = master
    .filter((j) => j.status === 'queued' && (!j.next_attempt_at || Date.parse(j.next_attempt_at) <= now))
    // Waiting since it became runnable (a retry waits from its backoff's end).
    .map((j) => ({
      id: j.id,
      kind: j.kind,
      age_ms: Math.max(0, now - Date.parse(j.next_attempt_at ?? j.created_at)),
    }));
  return { queued, running: master.filter((j) => j.status === 'running').length };
}

/** One provider's reachability for the `git` check (at most `timeoutMs`; an error is a failed check). */
export async function checkGitProvider(
  service: { check(name: string): Promise<{ ok: boolean; error: string | null }> },
  name: string,
  timeoutMs = 15_000,
): Promise<{ name: string; ok: boolean; error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const status = await Promise.race([
      service.check(name),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]);
    return status.ok ? { name, ok: true } : { name, ok: false, error: status.error ?? 'not reachable' };
  } catch (err) {
    return { name, ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** The newest finished `tool_preinstall` job of a node, as the tools check reads it. */
export function lastToolPreinstall(
  jobs: readonly Pick<Job, 'node_id' | 'status' | 'result' | 'error' | 'ended_at' | 'created_at'>[],
  nodeId: string,
): { finished_at: string; ok: number; failed: { name: string; error: string }[] } | null {
  const done = jobs
    .filter((j) => j.node_id === nodeId && (j.status === 'succeeded' || j.status === 'failed'))
    .sort((a, b) => (b.ended_at ?? b.created_at).localeCompare(a.ended_at ?? a.created_at))[0];
  if (!done) return null;
  const results = ((done.result as { tools?: Record<string, { outcome?: string; error?: string | null }> } | null)
    ?.tools ?? {}) as Record<string, { outcome?: string; error?: string | null }>;
  const failed = Object.entries(results)
    .filter(([, r]) => r.outcome === 'failed')
    .map(([name, r]) => ({ name, error: r.error ?? 'failed' }));
  if (done.status === 'failed' && !failed.length)
    failed.push({ name: 'preinstall', error: done.error ?? 'the job failed' });
  return {
    finished_at: done.ended_at ?? done.created_at,
    ok: Object.values(results).filter((r) => r.outcome !== 'failed').length,
    failed,
  };
}

/** The preview DNS check (`PreviewHost.checkDns`) as the doctor reads it. */
export async function previewDnsFacts(
  host: {
    checkDns(): Promise<{ source: string; ok: boolean; host: string | null; message: string }>;
  },
  timeoutMs = 10_000,
): Promise<{ off: boolean; ok: boolean; host: string | null; message: string }> {
  let timer: NodeJS.Timeout | undefined;
  const r = await Promise.race([
    host.checkDns(),
    new Promise<{ source: string; ok: boolean; host: string | null; message: string }>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            source: 'timeout',
            ok: false,
            host: null,
            message: `DNS lookup gave no answer within ${timeoutMs / 1000} s`,
          }),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  return { off: r.source === 'off', ok: r.ok, host: r.host, message: r.message };
}
