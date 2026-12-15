// VM-1993 (race-): a parallel test session that rejected a task keeps it in its task_ids. When the rework reaches review
// again, that session's `vibem next` hands it back as its "own" task although the rework is not in its checkout, the
// session may reject it again (only verify checks the checkout, VM-1962), and no newer session is offered it while the
// old one runs. Expected (SPEC §17.35 "Parallel test sessions"): a review task that reached review after a session
// started "is not in its checkout: the session's `vibem next` does not offer it"; a later session verifies it.
import type { Project, Run, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(async () => {
  // memoryDb's repository clock advances 1 s per stored timestamp, so runs and task history are ordered.
  n += 1;
  const made = (await call<Project>('POST', '/projects', { name: `Race T ${n}`, slug: `race-t-${n}` })).body;
  project = mdb.repos.projects.update(made.id, {
    config_overrides: { workflow: { mode: 'parallel' }, cycle: { max_hours: 10_000 } },
  } as never)!;
});
type Err = { error: { code: string; message: string; details?: { run_id?: string; reason?: string } } };

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (title: string) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, acceptance: ['works'] })).body;
const act = (t: Task, action: string, bearer: string, body: object = {}) =>
  call<Task & Err>('POST', `/tasks/${t.key}/${action}`, body, bearer);
const next = (bearer: string) => call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, bearer);
const take = (bearer: string) =>
  call<TaskNext & { started: boolean }>('POST', `/projects/${project.slug}/tasks/next`, {}, bearer);
const fresh = (t: Task) => mdb.repos.tasks.get(t.id)!;
/** Ends a run `succeeded`, `ended_at` on the repository clock (as `runs.end` stamps it). */
const end = (id: string) => {
  const at = mdb.repos.runs.update(id, { status: 'succeeded' } as never)!.updated_at;
  mdb.repos.runs.update(id, { ended_at: at } as never);
};

function startRun(mode: Run['mode']): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

/**
 * Dev run D builds T (its run ends, the work is on merge_to); test session X (started after) takes T and rejects it;
 * dev run E reworks T and reviews it (its run ends, merged) — after X started, so the rework is not in X's checkout.
 */
async function reworkedAfterReject() {
  const t = await create('Work rejected once');
  const d = startRun('dev');
  expect((await act(t, 'start', d.token)).status).toBe(200);
  expect((await act(t, 'review', d.token)).status).toBe(200);
  end(d.id);
  const x = startRun('test');
  expect((await next(x.token)).body.task?.key).toBe(t.key);
  expect((await act(fresh(t), 'reject', x.token, { note: 'acceptance 1 fails' })).status).toBe(200);
  const e = startRun('dev');
  expect((await take(e.token)).body).toMatchObject({ started: true, task: { key: t.key } });
  expect((await act(fresh(t), 'review', e.token)).status).toBe(200);
  end(e.id);
  return { t, x };
}

describe('a test session that rejected a task gets its rework back although it is not in its checkout (VM-1993)', () => {
  it("the old session's `vibem next` does not offer the rework (it reached review after the session started)", async () => {
    const { t, x } = await reworkedAfterReject();
    const answer = await next(x.token);
    expect(answer.body.task?.key ?? null).not.toBe(t.key);
  });

  it('after its verify is refused not_in_checkout, the old session is not handed the same task again', async () => {
    const { t, x } = await reworkedAfterReject();
    const verify = await act(fresh(t), 'verify', x.token, { note: 'all criteria pass' });
    expect(verify.body.error?.details?.reason).toBe('not_in_checkout');
    // "leave it and take your next task with `vibem next`" → the same task again: the session loops on it.
    expect((await next(x.token)).body.task?.key ?? null).not.toBe(t.key);
  });

  it('a session started after the rework is offered it while the old session still runs', async () => {
    const { t } = await reworkedAfterReject();
    const y = startRun('test');
    expect((await next(y.token)).body.task?.key ?? null).toBe(t.key);
  });

  it('the old session cannot reject the rework its checkout does not have (VM-1962 checks verify only)', async () => {
    const { t, x } = await reworkedAfterReject();
    const res = await act(fresh(t), 'reject', x.token, { note: 'acceptance 1 still fails' });
    expect({ status: res.status, reason: res.body.error?.details?.reason }).toEqual({
      status: 409,
      reason: 'not_in_checkout',
    });
    expect(fresh(t)).toMatchObject({ status: 'review', attempts: 1 });
  });
});
