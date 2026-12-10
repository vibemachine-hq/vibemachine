/**
 * A self-update that rolled back restores the backup the run's own `backup` step took, so the restarted master finds
 * the run rewound to "backup running" (task VM-1395). The master reconciles it with the update helper that survived
 * outside the database: the run continues at `wait`, which records the helper's result (rolled back, backup
 * restored) and removes the helper — never "interrupted by a master restart". Here: a file database, its online
 * backup taken in the backup step and copied over it while the master is down (what `vibem-master restore` does), and
 * a fake Docker whose helper container outlives the restart.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerApiError } from '@vibem/node';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { helperName, SelfTarget, type SelfTargetOptions } from '../src/pipelines/targets/self.js';
import { SecretVault } from '../src/secrets/index.js';
import { installSelfUpdateDefinition } from '../src/updates/self-update-pipeline.js';

let root: string;
let dbPath: string;
let db: MasterDatabase;
let app: FastifyInstance | undefined;
let owner: string;
let healthy = true;
const key = randomBytes(32);

/** Docker with containers that outlive the master; a helper runs until the test ends it. */
const containers = new Map<string, { status: string; exit: number; env: string[] }>();
const docker: SelfTargetOptions['docker'] = {
  json: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const create = /^\/containers\/create\?name=(.+)$/.exec(path);
    if (method === 'POST' && create) {
      const name = decodeURIComponent(create[1]!);
      containers.set(name, { status: 'created', exit: 0, env: (body as { Env: string[] }).Env });
      return { Id: name } as T;
    }
    const start = /^\/containers\/([^/]+)\/start$/.exec(path);
    if (start) {
      containers.get(start[1]!)!.status = 'running';
      return {} as T;
    }
    const inspect = /^\/containers\/([^/]+)\/json$/.exec(path);
    if (method === 'GET' && inspect) {
      const c = containers.get(decodeURIComponent(inspect[1]!));
      if (!c) throw new DockerApiError(404, 'no such container');
      return { State: { Status: c.status, ExitCode: c.exit }, Config: { Env: c.env } } as T;
    }
    if (method === 'GET' && path.startsWith('/containers/json?all=true&filters=')) {
      return [...containers.keys()].map((n) => ({ Names: [`/${n}`] })) as T;
    }
    if (method === 'DELETE') {
      containers.delete(decodeURIComponent(path.split('/')[2]!.split('?')[0]!));
      return {} as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  },
  imageExists: async () => true,
  imagePull: async () => {},
  logs: async () => 'self-update: the update to v0.5.2 failed\nself-update: rolled back to v0.5.1\n',
};

async function boot(): Promise<FastifyInstance> {
  const self = new SelfTarget({
    install: { method: 'install.sh', dir: '/opt/vibemachine' },
    docker,
    // The master's backup: an online copy of the database as it is now (the run: "backup running").
    backup: async () => {
      await db.sqlite.backup(join(root, 'backup.db'));
      return '/data/backups/vibem-backup-1';
    },
    currentTag: () => 'v0.5.1',
    pollMs: 10,
  });
  // The health check (VM-1400): a fake http target that answers what `healthy` says.
  const http = { run: async () => (healthy ? { exit_code: 0 } : { exit_code: 1, error: 'GET /api/v1/health: 502' }) };
  const a = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(root, 'data'), VIBEM_DB_PATH: dbPath }),
    logger: pino({ level: 'silent' }),
    db,
    tokens: new TokenService({ repos: db.repos }),
    vault: new SecretVault({ repos: db.repos, key }),
    pipelineTargets: { self, http },
  });
  await a.ready();
  return a;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'vibem-self-reconcile-'));
  mkdirSync(join(root, 'data'));
  dbPath = join(root, 'data', 'vibemachine.db');
  containers.clear();
  healthy = true;
  db = createMasterDatabase({ path: dbPath });
  owner = new TokenService({ repos: db.repos }).create({ scope: 'owner', name: 'owner' }).secret;
  app = await boot();
  const res = await call('POST', '/pipelines', installSelfUpdateDefinition(3100));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(method: string, url: string, payload?: object) {
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const v = probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const run = (id: string) => db.repos.pipelineRuns.get(id)!;
const statuses = (r: PipelineRun) => r.steps.map((s) => `${s.name}:${s.status}`);

/** Stops the master and copies the backup over its database (what `vibem-master restore` does). */
async function restoreBackup() {
  await app!.close();
  app = undefined;
  db.close();
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  copyFileSync(join(root, 'backup.db'), dbPath);
  db = createMasterDatabase({ path: dbPath });
}

/** Starts the update, waits for the wait step, then stops the master and restores the backup over its database. */
async function updateThenRestore(): Promise<string> {
  const started = await call('POST', '/pipelines/self-update/run', { vars: { TAG: 'v0.5.2' } });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = (started.body as unknown as PipelineRun).id;
  await until(() => (run(id).steps.find((s) => s.name === 'wait')?.status === 'running' ? true : undefined), 'wait');
  await app!.close();
  app = undefined;
  db.close();
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  copyFileSync(join(root, 'backup.db'), dbPath);
  db = createMasterDatabase({ path: dbPath });
  expect(statuses(run(id)).slice(0, 2)).toEqual(['backup:running', 'update:pending']);
  return id;
}

const ended = (id: string) =>
  until(() => {
    const r = run(id);
    const job = r.job_id ? db.repos.jobs.get(r.job_id) : undefined;
    return ['succeeded', 'failed', 'cancelled'].includes(r.status) && job?.status !== 'running' ? r : undefined;
  }, `run ${id} to end`);

describe('a self-update rolled back with its own backup (VM-1395)', () => {
  it('the restarted master records the helper’s result: rolled back, backup restored; the helper is removed', async () => {
    const id = await updateThenRestore();
    const helper = containers.get(helperName(id))!;
    expect(helper.env).toEqual(
      expect.arrayContaining(['TAG=v0.5.2', 'PREVIOUS=v0.5.1', 'BACKUP=/data/backups/vibem-backup-1']),
    );
    Object.assign(helper, { status: 'exited', exit: 1 });
    app = await boot();
    const r = await ended(id);
    expect(r.status).toBe('failed');
    expect(r.error).toBe(
      'step wait failed: the update to v0.5.2 failed and was rolled back to v0.5.1 with the backup restored',
    );
    expect(statuses(r)).toEqual([
      'backup:succeeded',
      'update:succeeded',
      'wait:failed',
      'health:skipped',
      'restore:skipped',
    ]);
    const [backup, update, wait] = r.steps;
    expect(backup!.outputs).toEqual({ backup: '/data/backups/vibem-backup-1' });
    expect(update!.outputs).toEqual({ previous: 'v0.5.1' });
    expect(update!.error).toContain('a restored backup had rewound this run');
    expect(wait!.exit_code).toBe(1);
    expect(containers.has(helperName(id))).toBe(false);
    const detail = await call('GET', `/pipeline-runs/${id}`);
    expect((detail.body.logs as Record<string, string>).wait).toContain('self-update: rolled back to v0.5.1');
  });

  it('a helper still at work when the master is back: the run waits for it', async () => {
    const id = await updateThenRestore();
    app = await boot();
    await until(() => (run(id).steps.find((s) => s.name === 'wait')?.status === 'running' ? true : undefined), 'wait');
    Object.assign(containers.get(helperName(id))!, { status: 'exited', exit: 1 });
    const r = await ended(id);
    expect(r.error).toContain('rolled back to v0.5.1');
  });

  it('without the helper nothing is known: the run fails as interrupted', async () => {
    const id = await updateThenRestore();
    containers.clear();
    app = await boot();
    const r = await ended(id);
    expect(r.error).toBe('interrupted by a master restart: rerun it from the step');
    expect(statuses(r).slice(0, 3)).toEqual(['backup:cancelled', 'update:cancelled', 'wait:cancelled']);
  });
});

describe('a failed health check rolled back by the restore step’s helper (VM-1400)', () => {
  it('the rewound run ends as it ended: health failed, rolled back with the backup restored; the helper is removed', async () => {
    healthy = false;
    // The installed definition with a health check that fails at once (no retries).
    expect((await call('DELETE', '/pipelines/self-update')).status).toBeLessThan(300);
    const def = installSelfUpdateDefinition(3100);
    def.steps = def.steps!.map((st) => (st.name === 'health' ? { ...st, retries: 0 } : st));
    expect((await call('POST', '/pipelines', def)).status).toBe(201);
    const started = await call('POST', '/pipelines/self-update/run', { vars: { TAG: 'v0.5.2' } });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const id = (started.body as unknown as PipelineRun).id;
    await until(() => (containers.get(helperName(id))?.status === 'running' ? true : undefined), 'update helper');
    Object.assign(containers.get(helperName(id))!, { status: 'exited', exit: 0 });
    const first = await ended(id);
    expect(statuses(first)).toEqual([
      'backup:succeeded',
      'update:succeeded',
      'wait:succeeded',
      'health:failed',
      'restore:succeeded',
    ]);
    const rollback = containers.get(helperName(id, true))!;
    expect(rollback.env).toEqual(
      expect.arrayContaining([
        'MODE=rollback',
        'PREVIOUS=v0.5.1',
        'BACKUP=/data/backups/vibem-backup-1',
        'UPDATE=v0.5.2',
        'FAILED_STEP=health',
      ]),
    );
    // The rollback helper restores the run's own backup: the record is back at "backup running".
    await restoreBackup();
    expect(statuses(run(id)).slice(0, 2)).toEqual(['backup:running', 'update:pending']);
    healthy = true;
    app = await boot();
    const r = await ended(id);
    expect(r.status).toBe('failed');
    expect(r.error).toBe('step health failed: rolled back to v0.5.1 with the backup restored');
    expect(statuses(r)).toEqual([
      'backup:succeeded',
      'update:succeeded',
      'wait:succeeded',
      'health:failed',
      'restore:succeeded',
    ]);
    const [backup, update, wait, health, restore] = r.steps;
    expect(backup!.outputs).toEqual({ backup: '/data/backups/vibem-backup-1' });
    expect(update!.outputs).toEqual({ previous: 'v0.5.1' });
    expect(wait!.outputs).toEqual({ result: 'updated' });
    expect(health!.error).toContain('lost with the restored backup');
    expect(restore!.error).toContain('a restored backup had rewound this run');
    const detail = await call('GET', `/pipeline-runs/${id}`);
    expect((detail.body.logs as Record<string, string>).restore).toContain(
      `rolling back to v0.5.1 from v0.5.2 in ${helperName(id, true)}`,
    );
    // Still at work when the master came back; removed once it exited.
    expect(containers.has(helperName(id, true))).toBe(true);
    rollback.status = 'exited';
    await until(() => (containers.has(helperName(id, true)) ? undefined : true), 'the rollback helper removed');
  });

  it('a rollback helper of a run that was not rewound is removed after the restart too', async () => {
    containers.set(helperName('01JOLDRUN0000000000000000', true), { status: 'exited', exit: 0, env: [] });
    await app!.close();
    app = await boot();
    await until(
      () => (containers.has(helperName('01JOLDRUN0000000000000000', true)) ? undefined : true),
      'the old rollback helper removed',
    );
  });
});
