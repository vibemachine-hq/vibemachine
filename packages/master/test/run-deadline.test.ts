// No new task near the deadline (task VM-84): a work run with fewer than `min(30, ⌊limit/4⌋)` (VM-1601)
// minutes left gets 409 too_late_in_run for new tasks from `task next` and `task start`, keeps its own; the owner's
// live time limit (`control.max_run_minutes`) counts; 0 turns the rule off; the owner is unaffected.
import type { Project, Task, TaskNext } from '@vibem/shared';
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

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'late', name: 'Late' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  // A master that starts ends started runs without a node (VM-2330): the runs below begin after it.
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

/** A running dev run started `ago` minutes ago (default limit 120 min, no new task in the last 30). */
function devRun(ago: number): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date(Date.now() - ago * 60_000).toISOString() });
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (title: string) => (await call<Task>('POST', '/projects/late/tasks', { title })).body;
type ErrorBody = { error: { code: string; message: string; details: { minutes_left: number; threshold: number } } };

describe('no new task near the run deadline (task VM-84)', () => {
  it('with time left a run takes tasks; under the threshold new ones answer 409, its own stay allowed', async () => {
    const [a, b] = [await create('A'), await create('B')];
    const early = devRun(10);
    expect((await call<TaskNext>('GET', '/projects/late/tasks/next', undefined, early.token)).body.task?.id).toBe(a.id);
    expect((await call('POST', `/tasks/${a.id}/start`, {}, early.token)).status).toBe(200);

    // Same claimed task, but the run is now 100 min in (20 min left < 30).
    mdb.repos.runs.update(early.id, { started_at: new Date(Date.now() - 100 * 60_000).toISOString() });
    const own = await call<TaskNext>('GET', '/projects/late/tasks/next', undefined, early.token);
    expect(own.status).toBe(200);
    expect(own.body.task?.id).toBe(a.id);
    expect((await call('POST', `/tasks/${a.id}/review`, {}, early.token)).status).toBe(200);

    const next = await call<ErrorBody>('GET', '/projects/late/tasks/next', undefined, early.token);
    expect(next.status).toBe(409);
    expect(next.body.error.code).toBe('too_late_in_run');
    expect(next.body.error.details).toEqual({ minutes_left: 19, threshold: 30 });
    expect(next.body.error.message).toMatch(/^19 min left in this run/);
    const start = await call<ErrorBody>('POST', `/tasks/${b.id}/start`, {}, early.token);
    expect(start.status).toBe(409);
    expect(start.body.error.code).toBe('too_late_in_run');
    // The owner is not a run: unaffected.
    expect((await call('POST', `/tasks/${b.id}/start`, {}, owner)).status).toBe(200);
  });

  it("the owner's live time limit extends the deadline; a stored min_minutes_for_new_task is ignored (VM-1601)", async () => {
    const c = await create('C');
    const late = devRun(100);
    expect((await call('GET', '/projects/late/tasks/next', undefined, late.token)).status).toBe(409);
    mdb.repos.runs.update(late.id, {
      control: { paused_at: null, max_run_minutes: 240, cpus: null, memory_mb: null },
    });
    expect((await call<TaskNext>('GET', '/projects/late/tasks/next', undefined, late.token)).body.task?.id).toBe(c.id);
    mdb.repos.runs.update(late.id, { control: null });
    // The old setting is dropped on read: the derived 30 min of a 120 min run still apply.
    mdb.repos.projects.update(project.id, {
      config_overrides: { modes: { dev: { min_minutes_for_new_task: 0 } } },
    } as never);
    expect((await call('POST', `/tasks/${c.id}/start`, {}, late.token)).status).toBe(409);
  });

  it('the margin is at most a quarter of a short run length', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { modes: { dev: { max_run_minutes: 20 } } } } as never);
    const d = await create('D');
    // 20 min limit → margin 5 min: 10 min in, a new task is fine; 16 min in (4 left), it is not.
    const run = devRun(10);
    expect((await call<TaskNext>('GET', '/projects/late/tasks/next', undefined, run.token)).body.task?.id).toBe(d.id);
    mdb.repos.runs.update(run.id, { started_at: new Date(Date.now() - 16 * 60_000).toISOString() });
    const late = await call<ErrorBody>('GET', '/projects/late/tasks/next', undefined, run.token);
    expect(late.body.error.details).toEqual({ minutes_left: 3, threshold: 5 });
  });

  it('no task to offer is not an error, even late', async () => {
    const late = devRun(110);
    const r = await call<TaskNext>('GET', '/projects/late/tasks/next', undefined, late.token);
    expect(r.status).toBe(200);
    expect(r.body.task).toBeNull();
  });
});
