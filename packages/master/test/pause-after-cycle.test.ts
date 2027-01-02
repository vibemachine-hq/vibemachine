// Pause after cycle (task VM-945): the project drains — no new task for dev or side-mode runs (so the scheduler starts
// none), active runs finish their own tasks, their work is merged and test runs verify it — then it pauses (the normal
// pause, VM-939) with a summary question; resuming while it drains cancels it. Scenario over a real app: tasks/next,
// next-mode (the scheduler's mode choice) and the scheduler status.
import type { InboxItem, NextModeView, PausePoint, Project, Run, SchedulerStatus, Task, TaskNext } from '@vibem/shared';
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
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  project = (await call<Project>('POST', '/projects', { name: 'Drain', slug: 'drain' })).body;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = async (title: string, extra: object = {}) =>
  (await call<Task>('POST', '/projects/drain/tasks', { title, ...extra })).body;
const act = (t: Task, action: string, bearer = owner, body: object = {}) =>
  call('POST', `/tasks/${t.key}/${action}`, body, bearer);
const status = () => mdb.repos.projects.get(project.id)!.status;
const task = (t: Task) => mdb.repos.tasks.get(t.id)!;
const pauseItems = () =>
  mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.dedup_key === `pause-point:${project.id}`);
const next = async (bearer: string) =>
  (await call<TaskNext>('GET', '/projects/drain/tasks/next', undefined, bearer)).body;

function startRun(mode: Run['mode']): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() });
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}
/** Ends a run the way the node's exit report does: `run.ended` on the bus. */
const endRun = (id: string) => app.runs!.end(mdb.repos.runs.get(id)!, 'succeeded', 'finished', 'test');

describe('pause after cycle (VM-945)', () => {
  it('stops hand-outs at once, lets the active run finish, its work gets tested, then pauses with a summary', async () => {
    const [a, b, c, d] = [await create('A'), await create('B'), await create('C'), await create('D')];
    const dev = startRun('dev');
    expect((await act(a, 'start', dev.token)).status).toBe(200);
    // B was finished before the drain and waits for its test: it belongs to the cycle too.
    for (const s of ['start', 'review']) await act(b, s);

    const added = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body).toMatchObject({
      trigger: { kind: 'cycle', fixups: 'leave' },
      label: 'after this cycle (2 tasks in flight)',
      fired_at: null,
    });
    expect((added.body.trigger as { task_ids: string[] }).task_ids.sort()).toEqual([a.id, b.id].sort());
    expect(added.body.waiting).toEqual([
      `dev run ${dev.id.slice(-6)} running (${a.key})`,
      `${b.key} in review, waits for a test run`,
    ]);
    // Asking again keeps the one drain.
    const again = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
    expect(again.body.id).toBe(added.body.id);
    expect(status()).toBe('active');

    // No new task for dev runs — not for the active one, not for a new one — but the active run keeps its own.
    expect((await next(dev.token)).task?.id).toBe(a.id);
    const other = startRun('dev');
    expect((await next(other.token)).task).toBeNull();
    const why = await call<TaskNext>('GET', '/projects/drain/tasks/next?explain=true', undefined, other.token);
    expect(why.body.task).toBeNull();
    expect(why.body.reason).toContain('the project drains for a pause after cycle');
    endRun(other.id);

    // The scheduler's mode choice: dev has no work any more, but the dev phase's run still works (workflow.mode
    // direct, VM-1785: no test beside it).
    const mode = (await call<NextModeView>('GET', '/projects/drain/next-mode')).body;
    expect(mode.inputs?.dev_work).toBe(false);
    expect(mode).toMatchObject({ mode: null, phase: { current: 'dev' } });
    expect(mode.pause?.draining).toMatchObject({ id: added.body.id, fixups: 'leave' });
    // The scheduler status line says the project drains.
    const sched = (await call<SchedulerStatus>('GET', '/scheduler')).body;
    expect(sched.projects.find((p) => p.slug === 'drain')?.reason).toContain('draining (pause after cycle)');

    // The dev run hands in A and ends: still draining, A and B wait for their test.
    expect((await act(a, 'review', dev.token)).status).toBe(200);
    endRun(dev.id);
    expect(status()).toBe('active');
    // The dev phase is over: the cycle's review tasks make a test run due.
    expect((await call<NextModeView>('GET', '/projects/drain/next-mode')).body.mode).toBe('test');
    const list = (await call<{ items: PausePoint[] }>('GET', '/projects/drain/pause-points')).body.items;
    expect(list[0]!.waiting).toEqual([
      `${a.key} in review, waits for a test run`,
      `${b.key} in review, waits for a test run`,
    ]);

    // A test run verifies A and rejects B (a fix-up: left in ready by default); while it runs the drain goes on.
    const test = startRun('test');
    expect((await act(a, 'verify', test.token)).status).toBe(200);
    expect((await act(b, 'reject', test.token, { reason: 'fails its acceptance' })).status).toBe(200);
    expect(task(b).status).toBe('ready');
    expect(status()).toBe('active');
    // The fix-up is not handed out while the project drains (fixups: leave).
    const after = startRun('dev');
    expect((await next(after.token)).task).toBeNull();
    endRun(after.id);
    expect(status()).toBe('active');
    endRun(test.id);

    // Nothing in flight any more: paused, with the owner's summary.
    expect(status()).toBe('paused');
    const [item] = pauseItems();
    expect(item).toMatchObject({
      type: 'question',
      status: 'open',
      title: 'Paused after the cycle — check and resume',
    });
    expect(item!.context).toContain(`- Done: ${a.key}`);
    expect(item!.context).toContain(`- Tested: ${a.key}`);
    expect(item!.context).toContain(`- Left over: ${b.key} (ready)`);
    expect(item!.context).toContain('Fix-ups sent back by test runs were left in ready');
    expect(mdb.repos.pausePoints.get(added.body.id)!.fired_at).not.toBeNull();
    // C and D were never touched.
    expect([task(c).status, task(d).status]).toEqual(['ready', 'ready']);

    // Resume now: normal operation, dev work is handed out again.
    const answered = await call<InboxItem>('POST', `/inbox/${item!.id}/answer`, { option: 'resume' });
    expect(answered.status).toBe(200);
    expect(status()).toBe('active');
    const later = startRun('dev');
    expect((await next(later.token)).task).not.toBeNull();
  });

  it('fixups include: dev runs take the cycle tasks a test run sent back, nothing else', async () => {
    const [a, c] = [await create('A'), await create('C', { priority: 0 })];
    for (const s of ['start', 'review']) await act(a, s);
    const added = await call<PausePoint>('POST', '/projects/drain/pause-points', {
      after_cycle: true,
      fixups: 'include',
    });
    expect(added.body.label).toBe('after this cycle (1 task in flight, fix-ups included)');
    const test = startRun('test');
    expect((await act(a, 'reject', test.token, { reason: 'broken' })).status).toBe(200);
    endRun(test.id);
    expect(status()).toBe('active');
    const dev = startRun('dev');
    expect((await next(dev.token)).task?.id).toBe(a.id);
    expect((await act(a, 'start', dev.token)).status).toBe(200);
    expect((await act(a, 'review', dev.token)).status).toBe(200);
    expect((await next(dev.token)).task).toBeNull(); // C stays out of the cycle
    endRun(dev.id);
    const test2 = startRun('test');
    expect((await act(a, 'verify', test2.token)).status).toBe(200);
    endRun(test2.id);
    expect(status()).toBe('paused');
    expect(pauseItems()[0]!.context).toContain(`- Done: ${a.key}`);
    expect(task(c).status).toBe('ready');
  });

  it('cancel: resume while draining removes the drain; nothing in flight pauses at once; validation', async () => {
    const a = await create('A');
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    const added = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
    expect((await next(startRun('dev').token)).task).toBeNull();
    const resumed = await call<Project>('POST', '/projects/drain/resume', {});
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.status).toBe('active');
    expect(mdb.repos.pausePoints.get(added.body.id)).toBeUndefined();
    expect((await call<NextModeView>('GET', '/projects/drain/next-mode')).body.pause).toBeUndefined();
    const b = await create('B');
    expect((await next(startRun('dev').token)).task?.id).toBe(b.id);

    // Nothing in flight (runs ended, nothing in review): the project pauses at once.
    for (const r of mdb.repos.runs.list({ project_id: project.id, status: 'running' })) endRun(r.id);
    await act(a, 'review');
    await act(a, 'verify');
    const now = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
    expect(now.status).toBe(201);
    expect(now.body.fired_at).not.toBeNull();
    expect(status()).toBe('paused');
    // A paused project cannot start a drain.
    expect((await call('POST', '/projects/drain/pause-points', { after_cycle: true })).status).toBe(409);
    expect(
      (await call('POST', '/projects/drain/pause-points', { after_cycle: true, after_tasks: [a.key] })).status,
    ).toBe(400);
    expect((await call('POST', '/projects/drain/pause-points', { after_cycle: true, focus: true })).status).toBe(400);
    expect((await call('POST', '/projects/drain/pause-points', { after_tasks: [a.key], fixups: 'leave' })).status).toBe(
      400,
    );
  });

  it('pause, then resume during a drain leaves no hidden drain (VM-3195)', async () => {
    const a = await create('A');
    await act(a, 'start', startRun('dev').token);
    const added = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
    expect((await call('POST', '/projects/drain/pause', {})).status).toBe(200);
    expect(mdb.repos.pausePoints.get(added.body.id)).toBeDefined();
    expect((await call<Project>('POST', '/projects/drain/resume', {})).body.status).toBe('active');
    expect(mdb.repos.pausePoints.get(added.body.id)).toBeUndefined();
    expect((await call<NextModeView>('GET', '/projects/drain/next-mode')).body.pause).toBeUndefined();
    const sched = (await call<SchedulerStatus>('GET', '/scheduler')).body;
    expect(sched.projects.find((p) => p.slug === 'drain')?.reason).not.toContain('draining');
    const b = await create('B');
    expect((await next(startRun('dev').token)).task?.id).toBe(b.id);
  });

  it('a merge task filed while draining (a conflict of the cycle) holds the drain until it is done', async () => {
    const a = await create('A');
    const dev = startRun('dev');
    await act(a, 'start', dev.token);
    await call('POST', '/projects/drain/pause-points', { after_cycle: true });
    await act(a, 'review', dev.token);
    const merge = await create('Merge vibem/run-x', { type: 'merge' });
    endRun(dev.id);
    const test = startRun('test');
    await act(a, 'verify', test.token);
    endRun(test.id);
    expect(status()).toBe('active');
    const [point] = (await call<{ items: PausePoint[] }>('GET', '/projects/drain/pause-points')).body.items;
    expect(point!.waiting).toEqual([`${merge.key} (merge) ready`]);
    const mr = startRun('merge');
    for (const s of ['start', 'review']) await act(merge, s, mr.token);
    expect(status()).toBe('active'); // the merge run is still active
    endRun(mr.id);
    // The merged branch waits for its test like any review task.
    expect(status()).toBe('active');
    const tester = startRun('test');
    expect((await act(merge, 'verify', tester.token)).status).toBe(200);
    endRun(tester.id);
    expect(status()).toBe('paused');
  });
});
