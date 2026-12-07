// Runaway guards and per-token rate limits (task 171, SPEC §17.19).
import type { Project, Run } from '@vibem/shared';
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
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T10:00:00.000Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({
    slug: 'sync-music',
    name: 'Sync Music',
    config_overrides: { guards: { run: { dev: { tasks_created: 3 } }, rate: { run: { per_minute: 60, burst: 20 } } } },
  });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function devRun(): { run: Run; secret: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return { run, secret: tokens.create({ scope: `run:${run.id}` }).secret };
}
async function call(method: 'GET' | 'POST', url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    body: res.json() as { error?: { code: string; details?: unknown } },
    headers: res.headers,
  };
}

describe('run guards', () => {
  it('a run creating tasks beyond its guard gets 429, is stopped with reason guard and the owner is told', async () => {
    const { run, secret } = devRun();
    for (let i = 0; i < 3; i++) {
      expect((await call('POST', '/projects/sync-music/tasks', secret, { title: `t${i}` })).status).toBe(201);
    }
    const over = await call('POST', '/projects/sync-music/tasks', secret, { title: 'one too many' });
    expect(over.status).toBe(429);
    expect(over.body.error).toMatchObject({ code: 'guard_exceeded', details: { guard: 'tasks_created', limit: 3 } });
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(3);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
    const items = mdb.repos.inbox.list({ project_id: project.id });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'health', run_id: run.id, dedup_key: `guard:${run.id}` });
    expect(items[0]?.title).toContain('tasks_created');
    expect(items[0]?.context).toContain('tasks_created: 3');
    expect(items[0]?.context).toContain('POST /projects/:id/tasks');
    expect(mdb.repos.events.list({ type: 'run.ended' })[0]?.data).toMatchObject({ reason: 'guard' });
    // The run has ended, so its token is dead.
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(401);
  });

  it('bulk creates of a run count op by op: a bulk past the limit is refused whole and stops the run (VM-880)', async () => {
    const { run, secret } = devRun();
    const ops = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => ({
        op: 'create',
        project_id: project.id,
        task: { title: `bulk ${from + i}` },
      }));
    const first = await call('POST', '/tasks/bulk', secret, { ops: ops(2) });
    expect(first.status).toBe(200);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(2);
    // 2 + 2 > 3: nothing of the second request is created.
    const over = await call('POST', '/tasks/bulk', secret, { ops: ops(2, 2) });
    expect(over.status).toBe(429);
    expect(over.body.error).toMatchObject({ code: 'guard_exceeded', details: { guard: 'tasks_created', limit: 3 } });
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(2);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'guard' });
  });

  it('every request counts against api_calls', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { guards: { run: { dev: { api_calls: 5 } } } } });
    const { run, secret } = devRun();
    for (let i = 0; i < 5; i++) expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    expect(app.guards?.counts(run.id)?.api_calls).toBe(5);
    const r = await call('GET', '/projects/sync-music/tasks', secret);
    expect(r.body.error).toMatchObject({ code: 'guard_exceeded', details: { guard: 'api_calls', limit: 5 } });
    // The trip ended the run; its counters went with it (VM-688).
    expect(mdb.repos.runs.get(run.id)?.ended_at).toBeTruthy();
    expect(app.guards?.counts(run.id)).toBeUndefined();
  });

  it('the owner and controllers are not run-guarded', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await call('POST', '/projects/sync-music/tasks', owner, { title: `o${i}` })).status).toBe(201);
    }
  });
});

describe('rate limits', () => {
  it('token bucket per credential: burst, then 429 with Retry-After, refilled over time', async () => {
    const { secret } = devRun();
    for (let i = 0; i < 20; i++) expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    const limited = await call('GET', '/projects/sync-music/tasks', secret);
    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe('rate_limited');
    expect(limited.headers['retry-after']).toBe('1');
    clock += 1000; // 60/min → one request per second
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(200);
    expect((await call('GET', '/projects/sync-music/tasks', secret)).status).toBe(429);
    // Another run's token has its own bucket.
    expect((await call('GET', '/projects/sync-music/tasks', devRun().secret)).status).toBe(200);
  });

  it('the owner token is unaffected under normal load', async () => {
    for (let i = 0; i < 300; i++) {
      const r = await call('GET', '/projects/sync-music/tasks', owner);
      expect(r.status).toBe(200);
    }
  });
});

describe('guards and idempotent replays (task 188)', () => {
  // Bug 188 (fixed): guards.check used to run before the idempotency replay, so CLI retries of one create (same key, same body)
  // count as new task creates and stop the run although only one task exists.
  it('replays of one create do not count against tasks_created', async () => {
    const { run, secret } = devRun();
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/sync-music/tasks',
        headers: { authorization: `Bearer ${secret}`, 'idempotency-key': 'retry-188' },
        payload: { title: 'created once' },
      });
    for (let i = 0; i < 5; i++) expect((await send()).statusCode).toBe(201);
    expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
    expect(app.guards?.counts(run.id)?.tasks_created).toBe(1);
  });
});
