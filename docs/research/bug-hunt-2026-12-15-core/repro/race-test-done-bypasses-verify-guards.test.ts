// VM-1993 (race-): a test run may also complete a review task with `done` (`vibem task done`, POST /tasks/:id/done),
// and that path skips every guard `verify` has: the claim of another test session (checkClaim checks verify/reject
// only), the as-of-start checkout rule (VM-1962) and the browser evidence of UI tasks (VM-161). Expected (SPEC §17.35
// "Parallel test sessions", VM-1772 "two test runs never verify the same task", VM-1962, API.md task actions): a test
// run completes a review task only as `verify` would let it — another session's claim, a review newer than its
// checkout and a UI task without a screenshot are refused for `done` too.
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
  n += 1;
  const made = (await call<Project>('POST', '/projects', { name: `Race D ${n}`, slug: `race-d-${n}` })).body;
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
const create = async (title: string, extra: object = {}) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, acceptance: ['works'], ...extra })).body;
const act = (t: Task, action: string, bearer: string, body: object = {}) =>
  call<Task & Err>('POST', `/tasks/${t.key}/${action}`, body, bearer);
const next = (bearer: string) => call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, bearer);
const fresh = (t: Task) => mdb.repos.tasks.get(t.id)!;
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

/** A dev run built T and ended (its work is on merge_to): T waits in review. */
async function reviewed(title: string, extra: object = {}) {
  const t = await create(title, extra);
  const d = startRun('dev');
  expect((await act(t, 'start', d.token)).status).toBe(200);
  expect((await act(t, 'review', d.token)).status).toBe(200);
  end(d.id);
  return t;
}

describe("a test run's `done` skips the guards of `verify` (VM-1993 race-test-done)", () => {
  it('a review task another test session claimed is not completed by a second session with done', async () => {
    const t = await reviewed('Claimed by session X');
    const [x, y] = [startRun('test'), startRun('test')];
    expect((await next(x.token)).body.task?.key).toBe(t.key); // X claims T
    // Y read T from its (stale) review queue: verify is refused, naming X…
    const verify = await act(fresh(t), 'verify', y.token, { note: 'ok' });
    expect(verify.body.error?.details?.run_id).toBe(x.id);
    // …and so must done be.
    const done = await act(fresh(t), 'done', y.token, { note: 'ok' });
    expect({ status: done.status, holder: done.body.error?.details?.run_id }).toEqual({ status: 409, holder: x.id });
    expect(fresh(t).status).toBe('review');
  });

  it('a session does not complete with done a review that reached review after its checkout (VM-1962)', async () => {
    const early = startRun('test');
    const t = await reviewed('Reviewed after the session started');
    const verify = await act(fresh(t), 'verify', early.token, { note: 'ok' });
    expect(verify.body.error?.details?.reason).toBe('not_in_checkout');
    const done = await act(fresh(t), 'done', early.token, { note: 'ok' });
    expect({ status: done.status, reason: done.body.error?.details?.reason }).toEqual({
      status: 409,
      reason: 'not_in_checkout',
    });
  });

  it('a UI task is not completed with done without a screenshot (VM-161)', async () => {
    const t = await reviewed('Settings page button', { labels: ['ui'] });
    const x = startRun('test');
    const verify = await act(fresh(t), 'verify', x.token, { note: 'looks fine' });
    expect(verify.body.error?.code).toBe('browser_check_missing');
    const done = await act(fresh(t), 'done', x.token, { note: 'looks fine' });
    expect({ status: done.status, code: done.body.error?.code }).toEqual({
      status: 409,
      code: 'browser_check_missing',
    });
  });
});

describe("a dev run's `block` skips the claim check (VM-1993 race-test-done)", () => {
  it('a dev run does not block a task another dev run is working on', async () => {
    const t = await create('Held by dev run E');
    const [e, f] = [startRun('dev'), startRun('dev')];
    expect((await act(t, 'start', e.token)).status).toBe(200);
    // F's review of E's task is refused (VM-1772)…
    expect((await act(fresh(t), 'review', f.token)).body.error?.details?.run_id).toBe(e.id);
    // …but its block takes the task out of E's hands.
    const block = await act(fresh(t), 'block', f.token, { note: 'looks stuck to me' });
    expect({ status: block.status, holder: block.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
    expect(fresh(t).status).toBe('in_progress');
  });

  it('a dev run does not block a review task a test session is verifying', async () => {
    const t = await reviewed('Being verified by session X');
    const x = startRun('test');
    expect((await next(x.token)).body.task?.key).toBe(t.key);
    const f = startRun('dev');
    const block = await act(fresh(t), 'block', f.token, { note: 'needs a decision' });
    expect({ status: block.status, holder: block.body.error?.details?.run_id }).toEqual({ status: 409, holder: x.id });
    expect(fresh(t).status).toBe('review');
  });
});
