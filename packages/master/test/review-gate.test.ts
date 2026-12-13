// Work cycle gate (tasks VM-88, VM-1606): without room in the cycle (`cycle.size` − dev tasks in progress or review) a
// dev run gets 409 cycle_full for new tasks from `task next` and `task start`, keeps finishing its own, and the next run
// the scheduler chooses is a test pass. Concurrent starts never overshoot; other modes and the owner are unaffected.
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
  // Cycle size 2 for this project (the template database's clock is far behind: no early close here).
  // The cycle chooses the mode in workflow.mode parallel; direct mode goes by phase (VM-1785).
  mdb.repos.projects.update(project.id, {
    config_overrides: { workflow: { mode: 'parallel' }, cycle: { size: 2, max_hours: 100_000 } },
  } as never);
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

describe('the work cycle gate for dev runs (VM-88, VM-1606)', () => {
  type Err = { error: { code: string; details: unknown; message: string } };
  it('without room a dev run gets 409 cycle_full for new tasks, finishes its own; a test pass is next', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    toReview(await create('R1'));
    const dev = runToken('dev');

    // Room 1 of 2: the dev run takes and starts its first task; that fills the cycle.
    const first = await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(first.body.task?.id).toBe(a.id);
    expect((await call('POST', `/tasks/${a.id}/start`, {}, dev.token)).status).toBe(200);
    // Its own task in progress stays its next task: it is finished, not abandoned.
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token)).body.task?.id).toBe(a.id);
    // A new one is refused, from `next` once its own is in review, and from `start` at any time.
    const refused = await call<Err>('POST', `/tasks/${b.id}/start`, {}, dev.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'cycle_full',
      details: { size: 2, room: 0, in_progress: 1, review: 1, alias: 'review_queue_full', threshold: 2 },
    });
    expect(refused.body.error.message).toMatch(/end the run/);
    // The mode choice waits for the task in progress, then a test pass verifies the cycle.
    expect((await call<NextModeView>('GET', '/projects/gate/next-mode')).body).toMatchObject({
      mode: null,
      reason: 'cycle full (2/2 tasks): waiting for 1 task in progress',
      inputs: { cycle: { size: 2, in_progress: 1, review: 1, room: 0 } },
    });
    expect((await call('POST', `/tasks/${a.id}/review`, {}, dev.token)).status).toBe(200);
    const none = await call<Err>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('cycle_full');
    expect(mdb.repos.tasks.get(b.id)?.status).toBe('ready');
    const mode = await call<NextModeView>('GET', '/projects/gate/next-mode');
    expect(mode.body).toMatchObject({ mode: 'test', reason: 'cycle full (2/2 tasks), nothing in progress' });

    // A fresh dev run gets no room either; test runs and the owner are not gated.
    const fresh = runToken('dev');
    expect((await call<Err>('GET', '/projects/gate/tasks/next', undefined, fresh.token)).status).toBe(409);
    const test = runToken('test');
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, test.token)).status).toBe(200);
    expect((await call('POST', `/tasks/${c.id}/start`, {})).status).toBe(200);
  });

  it('size 3 and two parallel dev runs: concurrent starts never overshoot the cycle', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'parallel' }, cycle: { size: 3 } },
    } as never);
    const tasks = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map((t) => create(t)));
    const [r1, r2] = [runToken('dev'), runToken('dev')];
    // Both runs race for every task at once.
    const starts = await Promise.all(
      tasks.flatMap((t, i) => [
        call<Err>('POST', `/tasks/${t.id}/start`, {}, (i % 2 ? r1 : r2).token),
        call<Err>('POST', `/tasks/${t.id}/start`, {}, (i % 2 ? r2 : r1).token),
      ]),
    );
    expect(starts.filter((s) => s.status === 200)).toHaveLength(3);
    expect(mdb.repos.tasks.list(project.id, { status: 'in_progress' })).toHaveLength(3);
    // Both now get cycle_full for anything new, even after handing over.
    for (const r of [r1, r2]) {
      const next = await call<Err>('GET', '/projects/gate/tasks/next', undefined, r.token);
      if (next.status === 409) expect(next.body.error.code).toBe('cycle_full');
    }
    for (const t of mdb.repos.tasks.list(project.id, { status: 'in_progress' })) toReview(t);
    for (const r of [r1, r2]) {
      const next = await call<Err>('GET', '/projects/gate/tasks/next', undefined, r.token);
      expect(next.status).toBe(409);
      expect(next.body.error.code).toBe('cycle_full');
    }
    expect(mdb.repos.tasks.list(project.id, { status: ['in_progress', 'review'] })).toHaveLength(3);
  });

  it('the dev prompt tells the run to end at a full cycle', () => {
    const rule = 'If it answers `cycle_full`, take no new task, hand over what you have and end the run';
    // Steps are wrapped at 120 columns: compare with single spaces.
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    expect(flat(defaultHarness('dev'))).toContain(rule);
    expect(flat(renderHarness('dev', { options: DEFAULT_CONFIG.prompt_builder }).text)).toContain(rule);
  });
});

describe('old gate settings migrate to the cycle (VM-1601, VM-1606)', () => {
  it('a stored review_gate false is dropped and the threshold becomes the cycle size', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        workflow: { mode: 'parallel' },
        alternation: { test_review_threshold: 2, review_gate: false, test_max_hours: 100_000 },
      },
    } as never);
    const [a, b] = [await create('A'), await create('B')];
    toReview(await create('R1'));
    const dev = runToken('dev');
    mdb.repos.runs.update(dev.id, { task_ids: [a.id] });
    mdb.repos.tasks.update(a.id, { status: 'review' });
    const next = await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(next.status).toBe(409);
    expect((await call('POST', `/tasks/${b.id}/start`, {}, dev.token)).status).toBe(409);
    const mode = await call<NextModeView>('GET', '/projects/gate/next-mode');
    expect(mode.body).toMatchObject({ mode: 'test', inputs: { cycle: { size: 2 } } });
    const preview = await call<{ text: string; blocks: { sources: { path: string }[] }[] }>(
      'GET',
      `/projects/${project.id}/harness?mode=dev`,
    );
    expect(preview.body.text.replace(/\s+/g, ' ')).toContain('If it answers `cycle_full`');
    expect(preview.body.blocks.flatMap((b) => b.sources.map((s) => s.path))).not.toContain('alternation.review_gate');
  });
});

describe('tasks a dev run filed itself pass the review gate (VM-881)', () => {
  type Err = { error: { code: string } };
  async function fullQueueWithClaim() {
    const a = await create('A');
    toReview(await create('R1'));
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
    expect(refused.body.error.code).toBe('cycle_full');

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
    expect(refused.body.error.code).toBe('cycle_full');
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
