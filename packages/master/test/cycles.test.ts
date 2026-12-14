// Stored work cycles (task VM-1607): join on a dev start, full at a stored size (none since VM-1786), leave on release / reject, a test pass starts
// and ends the cycle (tasks left in review move on), GET /projects/:id/cycle, pause after this cycle closes the
// filling cycle and the context guard of dev runs. Over a real app on the memoryDb template.
import type { PausePoint, Project, ProjectCycles, Run, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { cycleLine, cycleRunEvent, projectCycles, testPassEnded, testPassStarted } from '../src/tasks/cycles.js';
import { memoryDb } from './db.js';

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
  const made = (await call<Project>('POST', '/projects', { name: `Cyc ${n}`, slug: `cyc-${n}` })).body;
  project = mdb.repos.projects.update(made.id, {
    config_overrides: { cycle: { max_hours: 10_000 } },
  } as never)!;
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (title: string, extra: object = {}) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, ...extra })).body;
const act = (t: Task, action: string, bearer = owner, body: object = {}) =>
  call<Task>('POST', `/tasks/${t.key}/${action}`, body, bearer);
const seq = (t: Task) => mdb.repos.tasks.get(t.id)!.cycle_seq ?? null;
const cycles = async () => (await call<ProjectCycles>('GET', `/projects/${project.slug}/cycle`)).body;

function startRun(mode: Run['mode'], extra: Partial<Run> = {}): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString(), ...extra } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

describe('work cycles (VM-1607)', () => {
  it('dev starts join the filling cycle, which has no size (VM-1786) and closes when a test pass starts', async () => {
    const [a, b, c, d] = [await create('A'), await create('B'), await create('C'), await create('D')];
    expect(await cycles()).toEqual({ filling: null, testing: null });
    const dev = startRun('dev');
    expect((await act(a, 'start', dev.token)).status).toBe(200);
    expect(seq(a)).toBe(1);
    let view = await cycles();
    expect(view.filling).toMatchObject({ seq: 1, state: 'filling', size: 0, tasks: { in_progress: 1, total: 1 } });
    const dev2 = startRun('dev');
    await act(b, 'start', dev2.token);
    await act(b, 'review', dev2.token);
    const dev3 = startRun('dev');
    await act(c, 'start', dev3.token);
    // No fill by count: three tasks keep it filling.
    view = await cycles();
    expect(view.filling).toMatchObject({ seq: 1, state: 'filling', tasks: { in_progress: 2, review: 1, total: 3 } });
    expect(cycleLine(view)).toBe('cycle 1 filling 3 tasks');
    // An owner start is no dev run: it joins nothing.
    expect((await act(d, 'start')).status).toBe(200);
    expect(seq(d)).toBeNull();
    // A test pass starting closes it.
    expect(testPassStarted(mdb.repos, project.id, 'no_dev_work')).toMatchObject({ seq: 1, state: 'testing' });
    expect((await cycles()).filling).toBeNull();
  });

  it('a cycle stored with a size before VM-1786 still fills at it; the next start opens one without a size', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    mdb.repos.cycles.open(project.id, 2);
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    await act(b, 'start', dev.token);
    const view = await cycles();
    expect(view.filling).toBeNull();
    expect(view.testing).toMatchObject({ seq: 1, state: 'full', size: 2, tasks: { in_progress: 2, total: 2 } });
    expect(view.testing!.full_at).not.toBeNull();
    expect(cycleLine(view)).toBe('cycle 1 full 2/2');
    await act(c, 'start', dev.token);
    expect(seq(c)).toBe(2);
    expect(mdb.repos.cycles.get(project.id, 2)).toMatchObject({ state: 'filling', size: 0 });
  });

  it('a released task leaves a filling cycle; a rejected one leaves its cycle in any state', async () => {
    const [a, b] = [await create('A'), await create('B')];
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    await act(a, 'release', dev.token, { note: 'not now' });
    expect(mdb.repos.tasks.get(a.id)!.status).toBe('ready');
    expect(seq(a)).toBeNull();
    await act(b, 'start', dev.token);
    await act(b, 'review', dev.token);
    expect(seq(b)).toBe(1);
    // A test pass starts: the filling cycle (one task in review) closes early and tests.
    expect(testPassStarted(mdb.repos, project.id, 'no_dev_work')).toMatchObject({
      seq: 1,
      state: 'testing',
      closed_by: 'no_dev_work',
    });
    const test = startRun('test');
    expect((await act(b, 'reject', test.token, { note: 'broken' })).status).toBe(200);
    expect(seq(b)).toBeNull();
    // Taken again by a dev run it joins the next cycle.
    const dev2 = startRun('dev');
    await act(b, 'start', dev2.token);
    expect(seq(b)).toBe(2);
  });

  it('a test pass ends the testing cycle; its tasks still in review move on to the filling cycle', async () => {
    const [a, b] = [await create('A'), await create('B')];
    const dev = startRun('dev');
    for (const t of [a, b]) {
      await act(t, 'start', dev.token);
      await act(t, 'review', dev.token);
    }
    // The dev run ended before the test session started: its work is in the session's checkout (VM-1962).
    mdb.repos.runs.update(dev.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    const test = startRun('test', { created_at: new Date(Date.now() + 1000).toISOString() });
    const run = mdb.repos.runs.get(test.id)!;
    cycleRunEvent(mdb.repos, 'run.started', run, Date.now());
    expect((await cycles()).testing).toMatchObject({ seq: 1, state: 'testing', closed_by: 'no_dev_work' });
    // A second session of the same pass shares the testing cycle.
    expect(testPassStarted(mdb.repos, project.id)).toMatchObject({ seq: 1 });
    expect((await act(a, 'verify', test.token, { note: 'ok' })).status).toBe(200);
    // The pass ends with its last test session (the run.ended subscriber).
    await app.runs!.end(mdb.repos.runs.get(test.id)!, 'succeeded', 'finished', 'test');
    expect(mdb.repos.cycles.get(project.id, 1)).toMatchObject({ state: 'done' });
    expect(mdb.repos.cycles.get(project.id, 1)!.done_at).not.toBeNull();
    expect(seq(a)).toBe(1);
    expect(seq(b)).toBe(2);
    expect((await cycles()).filling).toMatchObject({ seq: 2, tasks: { review: 1, total: 1 } });
    expect(testPassEnded(mdb.repos, project.id)).toBeNull();
  });

  it('a test pass starting after max_hours closes the filling cycle as max_hours', async () => {
    const a = await create('A');
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    await act(a, 'review', dev.token);
    const run = mdb.repos.runs.get(startRun('test').id)!;
    cycleRunEvent(mdb.repos, 'run.started', run, Date.now() + 20_000 * 3_600_000);
    expect(mdb.repos.cycles.get(project.id, 1)).toMatchObject({ state: 'testing', closed_by: 'max_hours' });
  });

  it('pause after this cycle closes the filling cycle', async () => {
    const a = await create('A');
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    const added = await call<PausePoint>('POST', `/projects/${project.slug}/pause-points`, { after_cycle: true });
    expect(added.status).toBe(201);
    expect(mdb.repos.cycles.get(project.id, 1)).toMatchObject({ state: 'full', closed_by: 'pause' });
  });

  it('context_full: a dev run past 60 % of its context window takes no new task, its own one it keeps', async () => {
    const [a, b] = [await create('A'), await create('B')];
    const dev = startRun('dev', { context_tokens: 130_000, context_window: 200_000 });
    await act(a, 'start', dev.token);
    // Its own task in progress it gets back.
    const own = await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, dev.token);
    expect(own.status).toBe(200);
    expect(own.body.task?.id).toBe(a.id);
    await act(a, 'review', dev.token);
    const next = await call<{ error: { code: string } }>(
      'GET',
      `/projects/${project.slug}/tasks/next`,
      undefined,
      dev.token,
    );
    expect(next.status).toBe(409);
    expect(next.body.error).toMatchObject({ code: 'context_full', details: { share: 0.65 } });
    // Below the share it hands out the next task.
    const fresh = startRun('dev', { context_tokens: 100_000, context_window: 200_000 });
    const ok = await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, fresh.token);
    expect(ok.status).toBe(200);
    expect(ok.body.task?.id).toBe(b.id);
    // Test runs are not guarded.
    const test = startRun('test', { context_tokens: 190_000, context_window: 200_000 });
    expect((await call('GET', `/projects/${project.slug}/tasks/next`, undefined, test.token)).status).not.toBe(409);
  });

  it('a test session takes review tasks of every cycle that reached review before it started (VM-1874)', async () => {
    // VM-1608 held back a later cycle's review tasks while a cycle was testing; they are eligible now.
    const one = mdb.repos.cycles.open(project.id, 3);
    mdb.repos.cycles.update(one.id, { state: 'testing', test_started_at: mdb.repos.cycles.now() });
    mdb.repos.cycles.open(project.id, 3);
    const review = (title: string, cycle: number | null) => {
      const t = mdb.repos.tasks.create({ project_id: project.id, title, status: 'review' } as never);
      return mdb.repos.tasks.update(t.id, { cycle_seq: cycle } as never)!;
    };
    const tasks = [review('later', 2), review('mine', 1), review('legacy', null)];
    const test = startRun('test');
    const offered: (string | undefined)[] = [];
    for (let i = 0; i < 4; i += 1) {
      const n = (await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, test.token)).body;
      offered.push(n.task?.title);
      if (n.task) await act(n.task, 'verify', test.token, { note: 'ok' });
    }
    expect(offered).toEqual([...offered.slice(0, 3), undefined]);
    expect(offered.slice(0, 3).sort()).toEqual(['later', 'legacy', 'mine']);
    expect(tasks.map((t) => mdb.repos.tasks.get(t.id)!.status)).toEqual(['done', 'done', 'done']);
  });

  it('full cycle, a testing cycle left over from a missed pass end: the next test run takes the review tasks (VM-1874)', async () => {
    // The prod deadlock of 2026-12-13: cycle 1 stayed testing (its pass end was missed), cycle 2 is full with every
    // task in review, the direct-mode dev phase is over, so dev runs get cycle_full.
    project = mdb.repos.projects.update(project.id, {
      config_overrides: { cycle: { max_hours: 1 }, workflow: { mode: 'direct' } },
    } as never)!;
    const stale = mdb.repos.cycles.open(project.id, 0);
    mdb.repos.cycles.update(stale.id, { state: 'testing', test_started_at: mdb.repos.cycles.now() });
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    const dev = startRun('dev');
    for (const t of [a, b]) {
      expect((await act(t, 'start', dev.token)).status).toBe(200);
      expect((await act(t, 'review', dev.token)).status).toBe(200);
    }
    // The dev phase started three hours ago (cycle.max_hours 1).
    mdb.repos.runs.update(dev.id, { started_at: new Date(Date.now() - 3 * 3_600_000).toISOString() } as never);
    const full = mdb.repos.cycles.list(project.id, ['filling'])[0]!;
    mdb.repos.cycles.update(full.id, { state: 'full', full_at: mdb.repos.cycles.now() });
    expect([seq(a), seq(b)]).toEqual([full.seq, full.seq]);
    await app.runs!.end(mdb.repos.runs.get(dev.id)!, 'succeeded', 'finished', 'dev');
    // Dev has nothing to do: the dev phase is over.
    const fresh = startRun('dev');
    const devNext = await call<{ error: { code: string } }>(
      'GET',
      `/projects/${project.slug}/tasks/next`,
      undefined,
      fresh.token,
    );
    expect(devNext.status).toBe(409);
    expect(devNext.body.error.code).toBe('cycle_full');
    mdb.repos.runs.update(fresh.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    // So the test run must: it reached review before the run started, whatever the leftover testing cycle says.
    // Created after every run ended (the template's repository clock stands still; ended_at is the real time).
    const test = startRun('test', { created_at: new Date(Date.now() + 1000).toISOString() });
    const scoped = (await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, test.token)).body;
    expect(scoped.reason ?? null).toBeNull();
    expect([a.id, b.id]).toContain(scoped.task?.id);
    // Its start ends the leftover pass and tests the full cycle.
    cycleRunEvent(mdb.repos, 'run.started', mdb.repos.runs.get(test.id)!, Date.now());
    expect(mdb.repos.cycles.get(project.id, stale.seq)).toMatchObject({ state: 'done' });
    expect(mdb.repos.cycles.get(project.id, full.seq)).toMatchObject({ state: 'testing' });
    for (let i = 0; i < 2; i += 1) {
      const n = (await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, test.token)).body;
      expect(n.task).toBeTruthy();
      await act(n.task!, 'verify', test.token, { note: 'ok' });
    }
    expect([a, b].map((t) => mdb.repos.tasks.get(t.id)!.status)).toEqual(['done', 'done']);
    expect(mdb.repos.tasks.get(c.id)!.status).toBe('ready');
  });

  it('a test session joining an active pass keeps its testing cycle (VM-1874)', async () => {
    const a = await create('A');
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    await act(a, 'review', dev.token);
    const first = startRun('test');
    cycleRunEvent(mdb.repos, 'run.started', mdb.repos.runs.get(first.id)!, Date.now());
    expect(mdb.repos.cycles.get(project.id, 1)).toMatchObject({ state: 'testing' });
    const second = startRun('test');
    cycleRunEvent(mdb.repos, 'run.started', mdb.repos.runs.get(second.id)!, Date.now());
    expect(mdb.repos.cycles.get(project.id, 1)).toMatchObject({ state: 'testing' });
    expect(mdb.repos.cycles.list(project.id, ['done'])).toEqual([]);
  });

  it('sessions queued together: the first start retires an abandoned pass, the others join the new one (VM-1974)', async () => {
    for (const both of ['queued', 'running'] as const) {
      const stale = mdb.repos.cycles.open(project.id, 0);
      mdb.repos.cycles.update(stale.id, { state: 'testing', test_started_at: mdb.repos.cycles.now() });
      const t = await create(`Current ${both}`);
      const dev = startRun('dev');
      await act(t, 'start', dev.token);
      await act(t, 'review', dev.token);
      const current = seq(t);
      expect(current).not.toBe(stale.seq);
      // Two test sessions before either start event is handled: the second still queued, or already running too.
      const at = Date.now();
      const a = startRun('test', { started_at: new Date(at).toISOString() } as Partial<Run>);
      const b = startRun('test', {
        started_at: new Date(at + 5).toISOString(),
        ...(both === 'queued' ? { status: 'queued' } : {}),
      } as Partial<Run>);
      cycleRunEvent(mdb.repos, 'run.started', mdb.repos.runs.get(a.id)!, at);
      expect(mdb.repos.cycles.get(project.id, stale.seq)).toMatchObject({ state: 'done' });
      expect(mdb.repos.cycles.get(project.id, current!)).toMatchObject({ state: 'testing' });
      const second = mdb.repos.runs.update(b.id, { status: 'running' })!;
      cycleRunEvent(mdb.repos, 'run.started', second, at + 5);
      // The second joins the pass the first started.
      expect(mdb.repos.cycles.get(project.id, current!)).toMatchObject({ state: 'testing' });
      const view = await cycles();
      expect(view.testing?.seq).toBe(current);
      expect(view.testing?.tasks.review).toBe(1);
      expect(view.filling?.tasks.review ?? 0).toBe(0);
      // Verified, both end: the pass ends with the last one.
      mdb.repos.tasks.update(t.id, { status: 'done' } as never);
      for (const r of [a, b]) mdb.repos.runs.update(r.id, { status: 'succeeded' } as never);
      cycleRunEvent(mdb.repos, 'run.ended', mdb.repos.runs.get(b.id)!, at + 10);
      expect(mdb.repos.cycles.get(project.id, current!)).toMatchObject({ state: 'done' });
      mdb.repos.runs.update(dev.id, { status: 'succeeded' } as never);
    }
  });

  it('a parallel test session cannot verify a review that arrived after its checkout; a later one can (VM-1962)', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
    const early = startRun('test');
    const t = await create('Later work');
    expect((await act(t, 'start')).status).toBe(200);
    expect((await act(t, 'review')).status).toBe(200);
    const next = await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, early.token);
    expect(next.body.task).toBeNull();
    expect(next.body.reason).toContain('next test pass');
    // Verify is refused the same way: nothing changes.
    const refused = await call<{ error: { code: string; message: string; details: { reason: string } } }>(
      'POST',
      `/tasks/${t.key}/verify`,
      { note: 'ok' },
      early.token,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('not_in_checkout');
    expect(refused.body.error.message).toContain('waits for the next test pass');
    expect(mdb.repos.tasks.get(t.id)?.status).toBe('review');
    // A session started after the review has it in its checkout and verifies it.
    const later = startRun('test', { created_at: new Date(Date.now() + 1000).toISOString() });
    const offered = await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, later.token);
    expect(offered.body.task?.id).toBe(t.id);
    expect((await act(t, 'verify', later.token, { note: 'ok' })).status).toBe(200);
    expect(mdb.repos.tasks.get(t.id)?.status).toBe('done');
    for (const r of [early, later]) mdb.repos.runs.update(r.id, { status: 'succeeded' } as never);
  });

  it('projectCycles without the repository reports nothing', () => {
    expect(projectCycles({ tasks: mdb.repos.tasks, projects: mdb.repos.projects }, project.id)).toEqual({
      filling: null,
      testing: null,
    });
  });
});
