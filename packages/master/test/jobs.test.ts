// Jobs API (task 172, SPEC §17.20): 202 {job_id}, list/show/logs, cancel/retry, scopes.
import type { Job, JobAccepted, JobStats, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let globalCtl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner, headers = {}) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, headers: res.headers };
}

describe('POST /system/gc', () => {
  it('returns 202 {job_id}; the job runs on the master, purges expired keys and logs it', async () => {
    const res = await call<JobAccepted>('POST', '/system/gc', {});
    expect(res.status).toBe(202);
    expect(res.body.job_id).toBe(res.body.job.id);
    expect(res.body.job).toMatchObject({ kind: 'gc', scope: 'global', runs_on: 'master', created_by: 'owner' });
    await app.jobs?.drain();
    const job = await call<Job>('GET', `/jobs/${res.body.job_id}`);
    expect(job.body).toMatchObject({ status: 'succeeded', result: { idempotency_keys_purged: 0 } });
    expect(job.headers.etag).toBe(`"${job.body.version}"`);
    const logs = await call<{ items: { line: string }[] }>('GET', `/jobs/${res.body.job_id}/logs`);
    expect(logs.body.items.map((l) => l.line)).toContain('expired idempotency keys removed: 0');
  });

  it('dedupes: a second gc while one is queued returns the same job; a key returns the keyed job', async () => {
    // Occupy the single worker slot so the gc job stays queued.
    app.jobs?.register(
      'hold',
      ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve())),
    );
    const hold = app.jobs!.enqueue({ kind: 'hold', scope: 'global', created_by: 'owner' }).job;
    app.jobs?.tick();
    const a = await call<JobAccepted>('POST', '/system/gc', {});
    const b = await call<JobAccepted>('POST', '/system/gc', {});
    expect(a.body.job.status).toBe('queued');
    expect(b.body.job_id).toBe(a.body.job_id);
    app.jobs?.cancel(app.jobs.load(hold.id), 'owner');
    await app.jobs?.drain();
    const k1 = await call<JobAccepted>('POST', '/system/gc', { key: 'nightly-2026-11-25' });
    await app.jobs?.drain();
    const k2 = await call<JobAccepted>('POST', '/system/gc', { key: 'nightly-2026-11-25' });
    expect(k2.body.job_id).toBe(k1.body.job_id);
    expect(k2.body.job.status).toBe('succeeded');
  });

  it('reuseQueued coalesces into a queued job only, never a running one (convergence jobs, task 298)', () => {
    const jobs = app.jobs!;
    const input = {
      kind: 'converge-test',
      scope: 'node' as const,
      node_id: null,
      runs_on: 'master' as const,
      params: {},
      max_attempts: 1,
      created_by: 'system',
    };
    const first = jobs.enqueue(input, { reuseQueued: true });
    expect(jobs.enqueue(input, { reuseQueued: true })).toEqual({ job: first.job, created: false });
    mdb.repos.jobs.update(first.job.id, { status: 'running' } as never);
    const second = jobs.enqueue(input, { reuseQueued: true });
    expect(second.created).toBe(true);
    // reuseActive would have handed out the running one.
    expect(jobs.enqueue(input, { reuseActive: true }).job.id).toBe(first.job.id);
  });

  it('is owner or global controller only', async () => {
    expect((await call('POST', '/system/gc', {}, ctl)).status).toBe(403);
    expect((await call('POST', '/system/gc', {}, globalCtl)).status).toBe(202);
  });
});

describe('/jobs', () => {
  const projectJob = () =>
    app.jobs!.enqueue({ kind: 'slow', scope: 'project', project_id: project.id, created_by: 'owner' }).job;

  it('filters by dotted kinds with the kind shorthand (VM-284)', async () => {
    const build = app.jobs!.enqueue({ kind: 'node.image_build', scope: 'global', created_by: 'owner' }).job;
    const prune = app.jobs!.enqueue({ kind: 'docker.prune', scope: 'global', created_by: 'owner' }).job;
    for (const [kind, job] of [
      ['node.image_build', build],
      ['docker.prune', prune],
    ] as const) {
      const res = await call<{ items: Job[] }>('GET', `/jobs?kind=${kind}`);
      expect(res.status).toBe(200);
      expect(res.body.items.map((j) => j.id)).toEqual([job.id]);
    }
    expect((await call('GET', '/jobs?kind=Bad..kind')).status).toBe(400);
  });

  it('repo and mirror find the pushes of one mirror behind any number of newer ones (VM-2696)', async () => {
    const push = (repo_id: string, mirror: string) =>
      app.jobs!.enqueue({
        kind: 'mirror_push',
        scope: 'project',
        project_id: project.id,
        params: { repo_id, mirror, branch: 'main' },
        created_by: 'owner',
      }).job.id;
    const old = push('R1', 'backup');
    push('R2', 'backup');
    push('R1', 'second');
    push('R1', 'second');
    const ids = async (query: string) =>
      (await call<{ items: Job[] }>('GET', `/jobs?kind=mirror_push&limit=1&${query}`)).body.items.map((j) => j.id);
    expect(await ids('repo=R1&mirror=backup')).toEqual([old]);
    expect(await ids('repo=R1&mirror=other')).toEqual([]);
  });

  it('lists newest first with filters; project controllers see their project only', async () => {
    const globalJob = app.jobs!.enqueue({ kind: 'export', scope: 'global', created_by: 'owner' }).job;
    const pj = projectJob();
    const all = await call<{ items: Job[] }>('GET', '/jobs');
    expect(all.body.items.map((j) => j.id)).toEqual([pj.id, globalJob.id]);
    expect((await call<{ items: Job[] }>('GET', '/jobs?filter[kind]=export')).body.items.map((j) => j.id)).toEqual([
      globalJob.id,
    ]);
    expect((await call<{ items: Job[] }>('GET', '/jobs?project=sync-music')).body.items.map((j) => j.id)).toEqual([
      pj.id,
    ]);
    expect((await call<{ items: Job[] }>('GET', '/jobs', undefined, ctl)).body.items.map((j) => j.id)).toEqual([pj.id]);
    expect((await call('GET', `/jobs/${globalJob.id}`, undefined, ctl)).status).toBe(403);
    expect((await call('GET', `/jobs/${pj.id}`, undefined, ctl)).status).toBe(200);
    expect((await call('GET', '/jobs/01JZZZZZZZZZZZZZZZZZZZZZZZ')).status).toBe(404);
  });

  it('stats count all jobs, not a page; project controllers their project only (VM-2537)', async () => {
    const add = (kind: string, project_id: string | null = null) =>
      mdb.repos.jobs.create({
        kind,
        scope: project_id ? 'project' : 'global',
        project_id,
        runs_on: 'node',
        created_by: 'owner',
      });
    await app.ready();
    for (let i = 0; i < 205; i++) add('gc');
    const end = (id: string, status: 'failed' | 'running', ended_at: string | null) =>
      mdb.repos.jobs.update(id, { status, ended_at });
    end(add('export', project.id).id, 'failed', '2026-12-01T10:00:00.000Z');
    end(add('export', project.id).id, 'failed', '2026-12-02T10:00:00.000Z');
    end(add('export').id, 'running', null);
    const all = await call<JobStats>('GET', '/jobs/stats?since=2026-12-02T00:00:00Z');
    expect(all.body).toEqual({
      total: 208,
      by_status: { queued: 205, running: 1, succeeded: 0, failed: 2, cancelled: 0 },
      kinds: [
        { kind: 'export', total: 3 },
        { kind: 'gc', total: 205 },
      ],
      failed_since: 1,
    });
    const own = { total: 2, failed_since: 2, kinds: [{ kind: 'export', total: 2 }] };
    expect((await call<JobStats>('GET', '/jobs/stats', undefined, ctl)).body).toMatchObject(own);
    expect((await call<JobStats>('GET', '/jobs/stats?project=sync-music')).body).toMatchObject(own);
    expect((await call('GET', '/jobs/stats?project=nope')).status).toBe(404);
  });

  it('cancel and retry, with If-Match and 409 for illegal moves', async () => {
    const pj = projectJob(); // no runner for `slow`: stays queued until the worker picks it up
    const stale = await call<{ error: { code: string } }>('POST', `/jobs/${pj.id}/cancel`, undefined, owner, {
      'if-match': '"9"',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    const cancelled = await call<Job>('POST', `/jobs/${pj.id}/cancel`, undefined, ctl);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', cancel_requested: true });
    expect((await call('POST', `/jobs/${pj.id}/cancel`)).status).toBe(409);
    app.jobs?.register('slow', () => Promise.resolve({ done: 1 }));
    const retried = await call<JobAccepted>('POST', `/jobs/${pj.id}/retry`);
    expect(retried.status).toBe(202);
    expect(retried.body.job).toMatchObject({ status: 'queued', attempts: 0 });
    await app.jobs?.drain();
    expect((await call<Job>('GET', `/jobs/${pj.id}`)).body.status).toBe('succeeded');
    expect((await call('POST', `/jobs/${pj.id}/retry`)).status).toBe(409);
  });

  it('announces job.* events with valid payloads', async () => {
    await call('POST', '/system/gc', {});
    await app.jobs?.drain();
    const types = mdb.repos.events
      .list({ types: ['job'], limit: 50 })
      .map((e) => e.type)
      .reverse();
    expect(types).toEqual(['job.created', 'job.updated', 'job.updated', 'job.updated', 'job.finished']);
  });
});
