// Review-queue gate (task VM-88): at `test_review_threshold` tasks in review a dev run that already claimed a task gets
// 409 review_queue_full for new tasks from `task next` and `task start`, keeps finishing its own, and the next run the
// scheduler chooses is a test run. Below the threshold, other modes and the owner are unaffected.
import type { NextModeView, Project, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { DEFAULT_CONFIG } from '@vibem/shared';
import { defaultHarness, renderHarness } from '../src/prompts/builder.js';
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
  project = mdb.repos.projects.create({ slug: 'gate', name: 'Gate' });
  // Threshold 2 for this project.
  mdb.repos.projects.update(project.id, { config_overrides: { alternation: { test_review_threshold: 2 } } } as never);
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

function runToken(mode: 'dev' | 'test'): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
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
const create = async (title: string) => (await call<Task>('POST', '/projects/gate/tasks', { title })).body;
const toReview = (t: Task) => mdb.repos.tasks.update(t.id, { status: 'review' });

describe('review queue gate for dev runs (task VM-88)', () => {
  it('a dev run with a claimed task gets 409 for new tasks at the threshold, finishes its own; tests run next', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    const r1 = await create('R1');
    toReview(r1);
    const dev = runToken('dev');

    // Below the threshold (1 < 2): the dev run takes and starts its first task.
    const first = await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(first.body.task?.id).toBe(a.id);
    expect((await call('POST', `/tasks/${a.id}/start`, {}, dev.token)).status).toBe(200);

    // The queue fills up (another run's task went to review).
    toReview(await create('R2'));
    // Its own task in progress stays its next task: it is finished, not abandoned.
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token)).body.task?.id).toBe(a.id);
    // A new one is refused, from `next` once its own is in review, and from `start` at any time.
    const refused = await call<{ error: { code: string; details: unknown; message: string } }>(
      'POST',
      `/tasks/${b.id}/start`,
      {},
      dev.token,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'review_queue_full', details: { review: 2, threshold: 2 } });
    expect(refused.body.error.message).toMatch(/end the run/);
    expect((await call('POST', `/tasks/${a.id}/review`, {}, dev.token)).status).toBe(200);
    const none = await call<{ error: { code: string } }>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('review_queue_full');
    expect(mdb.repos.tasks.get(b.id)?.status).toBe('ready');

    // The scheduler's choice for the next run is a test run.
    const mode = await call<NextModeView>('GET', '/projects/gate/next-mode');
    expect(mode.body).toMatchObject({ mode: 'test', reason: '3 tasks in review (threshold 2)' });

    // A fresh dev run (no task claimed yet, e.g. the owner forced dev) may still take its first task; test runs and
    // the owner are not gated.
    const fresh = runToken('dev');
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, fresh.token)).status).toBe(200);
    const test = runToken('test');
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, test.token)).status).toBe(200);
    expect((await call('POST', `/tasks/${c.id}/start`, {})).status).toBe(200);
  });

  it('the dev prompt tells the run to end at a full review queue', () => {
    const rule = 'If it answers that the review queue is full, take no new task and end the run';
    // Steps are wrapped at 120 columns: compare with single spaces.
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    expect(flat(defaultHarness('dev'))).toContain(rule);
    // Also without a per-run task cap.
    const options = structuredClone(DEFAULT_CONFIG.prompt_builder);
    options.dev.max_tasks = null;
    expect(flat(renderHarness('dev', { options }).text)).toContain(rule);
  });
});

describe('review queue gate switch (VM-305)', () => {
  it('review_gate false: a dev run with a claimed task keeps taking tasks at the threshold; tests still run next', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { alternation: { test_review_threshold: 2, review_gate: false } },
    } as never);
    const [a, b] = [await create('A'), await create('B')];
    toReview(await create('R1'));
    toReview(await create('R2'));
    const dev = runToken('dev');
    mdb.repos.runs.update(dev.id, { task_ids: [a.id] });
    mdb.repos.tasks.update(a.id, { status: 'review' });
    const next = await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(next.status).toBe(200);
    expect(next.body.task?.id).toBe(b.id);
    expect((await call('POST', `/tasks/${b.id}/start`, {}, dev.token)).status).toBe(200);
    // The threshold still picks the next work run.
    const mode = await call<NextModeView>('GET', '/projects/gate/next-mode');
    expect(mode.body).toMatchObject({ mode: 'test' });
  });

  it('the dev prompt has no "end the run" line when the gate is off; the preview names the key', async () => {
    const rule = 'If it answers that the review queue is full';
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    expect(
      flat(renderHarness('dev', { options: DEFAULT_CONFIG.prompt_builder, reviewGate: false }).text),
    ).not.toContain(rule);
    mdb.repos.projects.update(project.id, { config_overrides: { alternation: { review_gate: false } } } as never);
    const preview = await call<{ text: string; blocks: { id: string; sources: { path: string }[] }[] }>(
      'GET',
      `/projects/${project.id}/harness?mode=dev`,
    );
    expect(preview.status).toBe(200);
    expect(flat(preview.body.text)).not.toContain(rule);
    expect(preview.body.blocks.flatMap((b) => b.sources.map((s) => s.path))).toContain('alternation.review_gate');
  });
});

describe('tasks a dev run filed itself pass the review gate (VM-881)', () => {
  type Err = { error: { code: string } };
  async function fullQueueWithClaim() {
    const a = await create('A');
    toReview(await create('R1'));
    toReview(await create('R2'));
    const dev = runToken('dev');
    mdb.repos.runs.update(dev.id, { task_ids: [a.id] });
    mdb.repos.tasks.update(a.id, { status: 'review' });
    return dev;
  }

  it('a filed task is started and reviewed at a full queue; an unrelated new task is still refused', async () => {
    const dev = await fullQueueWithClaim();
    const unrelated = await create('Unrelated');
    const filed = (await call<Task>('POST', '/projects/gate/tasks', { title: 'Flaky test' }, dev.token)).body;
    expect(filed.created_by).toBe(`run:${dev.id}`);

    const refused = await call<Err>('POST', `/tasks/${unrelated.id}/start`, {}, dev.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('review_queue_full');

    expect((await call('POST', `/tasks/${filed.id}/start`, {}, dev.token)).status).toBe(200);
    expect((await call('POST', `/tasks/${filed.id}/review`, {}, dev.token)).status).toBe(200);
    expect(mdb.repos.tasks.get(filed.id)?.status).toBe('review');
    expect(mdb.repos.tasks.get(unrelated.id)?.status).toBe('ready');
  });

  it('a task another run filed is not the run’s own', async () => {
    const dev = await fullQueueWithClaim();
    const other = runToken('dev');
    const theirs = (await call<Task>('POST', '/projects/gate/tasks', { title: 'Theirs' }, other.token)).body;
    const refused = await call<Err>('POST', `/tasks/${theirs.id}/start`, {}, dev.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('review_queue_full');
  });

  it('review straight from ready: a filed task with its fix committed goes to review in one step', async () => {
    const dev = await fullQueueWithClaim();
    const filed = (await call<Task>('POST', '/projects/gate/tasks', { title: 'Flaky test' }, dev.token)).body;
    const res = await call<Task>('POST', `/tasks/${filed.id}/review`, { note: 'fixed in abc123' }, dev.token);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('review');
    expect(mdb.repos.runs.get(dev.id)?.task_ids).toContain(filed.id);
    // Not for tasks the run did not file: those still need start (invalid transition from ready).
    const unrelated = await create('Unrelated');
    expect((await call('POST', `/tasks/${unrelated.id}/review`, {}, dev.token)).status).toBe(409);
    expect(mdb.repos.tasks.get(unrelated.id)?.status).toBe('ready');
  });

  it('vibem next may hand the run a task it filed at a full queue', async () => {
    const dev = await fullQueueWithClaim();
    mdb.repos.tasks.update((await create('Unrelated')).id, { status: 'backlog' });
    const filed = (await call<Task>('POST', '/projects/gate/tasks', { title: 'Flaky test' }, dev.token)).body;
    const next = await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(next.status).toBe(200);
    expect(next.body.task?.id).toBe(filed.id);
  });
});
