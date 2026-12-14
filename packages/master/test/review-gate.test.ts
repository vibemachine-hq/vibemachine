// Work cycle gate (tasks VM-88, VM-1606; the cycle size went with VM-1786): in workflow.mode direct, once the dev phase
// is cycle.max_hours old and a following phase has work, a dev run gets 409 cycle_full for new tasks from `task next`
// and `task start`, keeps finishing its own, and the next run is a test pass. Parallel mode has no gate; other modes
// and the owner are never gated.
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
  // Direct mode with a dev phase of at most 2 h.
  mdb.repos.projects.update(project.id, {
    config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 2 } },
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

/**
 * A running run started now; `hours` > 0: the dev phase began that long ago (an earlier dev run of the phase, ended
 * — the run itself stays young, so its own deadline does not refuse it).
 */
function runToken(mode: 'dev' | 'test', hours = 0): { id: string; token: string } {
  if (hours > 0) {
    const opener = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    mdb.repos.runs.update(opener.id, {
      status: 'succeeded',
      started_at: at(hours),
      ended_at: at(hours - 0.5),
    } as never);
  }
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() } as never);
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

describe('the work cycle gate for dev runs (VM-88, VM-1606, VM-1786)', () => {
  type Err = { error: { code: string; details: unknown; message: string } };
  it('direct: after max_hours of dev phase with a task in review a dev run gets 409 cycle_full; it finishes its own', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    const dev = runToken('dev', 1);
    const opener = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== dev.id)!;
    // 1 h into the phase: tasks are handed out, however many wait in review.
    toReview(await create('R1'));
    toReview(await create('R2'));
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token)).body.task?.id).toBe(a.id);
    expect((await call('POST', `/tasks/${a.id}/start`, {}, dev.token)).status).toBe(200);
    // 3 h into the phase (max 2 h): its own task stays its next task, a new one is refused.
    mdb.repos.runs.update(opener.id, { started_at: new Date(Date.now() - 3 * 3_600_000).toISOString() } as never);
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token)).body.task?.id).toBe(a.id);
    const refused = await call<Err>('POST', `/tasks/${b.id}/start`, {}, dev.token);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'cycle_full', details: { hours: 3, max_hours: 2 } });
    expect(refused.body.error.message).toMatch(/the dev phase is over .*end the run/);
    expect((await call('POST', `/tasks/${a.id}/review`, {}, dev.token)).status).toBe(200);
    const none = await call<Err>('GET', '/projects/gate/tasks/next', undefined, dev.token);
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('cycle_full');
    expect(mdb.repos.tasks.get(b.id)?.status).toBe('ready');
    // Test runs and the owner are not gated.
    const test = runToken('test');
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, test.token)).status).toBe(200);
    expect((await call('POST', `/tasks/${c.id}/start`, {})).status).toBe(200);
  });

  it('direct: nothing waits for the next phases (no review, no merge task): the dev phase goes on', async () => {
    const a = await create('A');
    const dev = runToken('dev', 3);
    expect((await call<TaskNext>('GET', '/projects/gate/tasks/next', undefined, dev.token)).body.task?.id).toBe(a.id);
    // A ready merge task closes it.
    mdb.repos.tasks.create({ project_id: project.id, title: 'merge', type: 'merge', status: 'ready' } as never);
    expect((await call<Err>('GET', '/projects/gate/tasks/next', undefined, dev.token)).status).toBe(409);
  });

  it('parallel: no gate however old the dev runs and however many tasks wait in review', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'parallel' }, cycle: { max_hours: 2 } },
    } as never);
    const tasks = await Promise.all(['A', 'B', 'C'].map((t) => create(t)));
    for (let i = 0; i < 12; i += 1) toReview(await create(`R${i}`));
    const dev = runToken('dev', 10);
    for (const t of tasks) expect((await call('POST', `/tasks/${t.id}/start`, {}, dev.token)).status).toBe(200);
  });

  it('the dev prompt tells the run to end at a full cycle', () => {
    const rule = 'If it answers `cycle_full`, take no new task, hand over what you have and end the run';
    // Steps are wrapped at 120 columns: compare with single spaces.
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    expect(flat(defaultHarness('dev'))).toContain(rule);
    expect(flat(renderHarness('dev', { options: DEFAULT_CONFIG.prompt_builder }).text)).toContain(rule);
  });
});

describe('old gate settings migrate (VM-1601, VM-1606, VM-1786)', () => {
  it('a stored review_gate, review threshold and cycle size are dropped; the dev prompt keeps the cycle_full rule', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        workflow: { mode: 'direct' },
        alternation: { test_review_threshold: 2, review_gate: false, test_max_hours: 2 },
        cycle: { size: 2 },
      },
    } as never);
    const [a, b] = [await create('A'), await create('B')];
    toReview(await create('R1'));
    const dev = runToken('dev', 3);
    mdb.repos.runs.update(dev.id, { task_ids: [a.id] });
    mdb.repos.tasks.update(a.id, { status: 'review' });
    // test_max_hours became cycle.max_hours (2 h): the 3 h old dev phase is over.
    expect((await call('GET', '/projects/gate/tasks/next', undefined, dev.token)).status).toBe(409);
    expect((await call('POST', `/tasks/${b.id}/start`, {}, dev.token)).status).toBe(409);
    const mode = await call<NextModeView>('GET', '/projects/gate/next-mode');
    expect(mode.body.inputs?.cycle).toEqual({
      max_hours: 2,
      in_progress: 0,
      review: 2,
      oldest_review_at: expect.any(String),
    });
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
    // The direct-mode dev phase is past its 2 h.
    const dev = runToken('dev', 3);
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
