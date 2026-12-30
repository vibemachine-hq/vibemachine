// VM-2009 (found by VM-1993, findings R2 and race-test-done): parking a task (block, a blocking inbox item, an owner
// check) and a test run's `done` pass the claim checks. Only the run that holds a task parks it, never becomes a second
// holder by trying, and a test run's `done` of a review passes verify's gates: another session's claim (VM-1772), the
// as-of-start checkout (VM-1962) and the browser evidence of UI tasks (VM-161). Rights rows: test/rights.e2e.test.ts.
import type { Project, Run, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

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
  // ended_at = the row's own update time, as the run service writes it.
  const ended = mdb.repos.runs.update(id, { status: 'succeeded' } as never) as unknown as { updated_at: string };
  mdb.repos.runs.update(id, { ended_at: ended.updated_at } as never);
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

describe("a test run's `done` passes the guards of `verify` (VM-2009)", () => {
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

describe('parking a task another run holds (VM-2009)', () => {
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
  it('a dev run does not send a task another dev run holds to an owner check, nor becomes its holder', async () => {
    const t = await create('Held by dev run E for an owner check');
    const [e, f] = [startRun('dev'), startRun('dev')];
    expect((await act(t, 'start', e.token)).status).toBe(200);
    const wait = await act(fresh(t), 'wait-owner', f.token, {
      owner_steps: [{ do: 'Pay with a test card on a phone', look_for: 'the receipt', minutes: 3 }],
      place: 'Phone',
      verified_in: 'fixtures',
      evidence: 'unit tests of the checkout form',
      left_for_owner: 'a real phone',
    });
    expect({ status: wait.status, holder: wait.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
    expect(fresh(t).status).toBe('in_progress');
    expect(mdb.repos.inbox.list({ project_id: project.id, type: 'owner_task' })).toHaveLength(0);
    expect(mdb.repos.runs.get(f.id)?.task_ids).not.toContain(t.id);
    // A refused block adds no second holder either.
    await act(fresh(t), 'block', f.token, { note: 'stuck' });
    expect(mdb.repos.runs.get(f.id)?.task_ids).not.toContain(t.id);
  });

  it('a blocking inbox item of a run does not block a task another run holds; its own task it still blocks', async () => {
    const t = await create('Held by dev run E, linked by F');
    const [e, f] = [startRun('dev'), startRun('dev')];
    expect((await act(t, 'start', e.token)).status).toBe(200);
    const item = await call<Err>(
      'POST',
      '/inbox',
      { type: 'blocked', title: 'Needs a decision', task_ids: [t.key] },
      f.token,
    );
    expect({ status: item.status, holder: item.body.error?.details?.run_id }).toEqual({ status: 409, holder: e.id });
    expect(fresh(t).status).toBe('in_progress');
    const own = await call(
      'POST',
      '/inbox',
      { type: 'blocked', title: 'Needs a decision', task_ids: [t.key] },
      e.token,
    );
    expect(own.status).toBe(201);
    expect(fresh(t).status).toBe('blocked');
  });
});
