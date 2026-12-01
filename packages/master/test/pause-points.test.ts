// Pause points (task VM-95): opt-in — without one nothing pauses; after tasks (done or review) or a milestone the
// project pauses, a question asks to resume ("Resume now" resumes; resuming resolves it), a running run gets 409
// project_paused for new tasks but finishes its own; focus gives out only the trigger's tasks (+ allow) while pending.
import type { InboxItem, NextModeView, PausePoint, Project, Task, TaskNext } from '@vibem/shared';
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
  project = (await call<Project>('POST', '/projects', { name: 'Pause', slug: 'pause' })).body;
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
  (await call<Task>('POST', '/projects/pause/tasks', { title, ...extra })).body;
const act = (t: Task, action: string, bearer = owner) => call('POST', `/tasks/${t.key}/${action}`, {}, bearer);
const status = () => mdb.repos.projects.get(project.id)!.status;
const pauseItems = () =>
  mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.dedup_key === `pause-point:${project.id}`);

function devRun(): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() });
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

describe('pause points (task VM-95)', () => {
  it('without a pause point the project never pauses', async () => {
    const a = await create('A');
    for (const s of ['start', 'review', 'verify']) expect((await act(a, s)).status).toBe(200);
    expect(status()).toBe('active');
    expect(pauseItems()).toHaveLength(0);
  });

  it('after tasks done: pauses, asks to resume; a running run takes no new task but finishes its own; Resume now resumes', async () => {
    const [a, b, c] = [await create('A'), await create('B'), await create('C')];
    const added = await call<PausePoint>('POST', '/projects/pause/pause-points', { after_tasks: [a.key, b.key] });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body).toMatchObject({ label: `after ${a.key}, ${b.key} done`, fired_at: null, recurring: false });
    const list = await call<{ items: PausePoint[] }>('GET', '/projects/pause/pause-points');
    expect(list.body.items.map((p) => p.id)).toEqual([added.body.id]);

    const run = devRun();
    expect((await act(c, 'start', run.token)).status).toBe(200);
    for (const s of ['start', 'review', 'verify']) await act(a, s);
    expect(status()).toBe('active'); // B is not done yet
    for (const s of ['start', 'review', 'verify']) await act(b, s);
    expect(status()).toBe('paused');
    const [item] = pauseItems();
    expect(item).toMatchObject({
      type: 'question',
      status: 'open',
      title: `Paused: after ${a.key}, ${b.key} done — check and resume`,
    });
    expect(mdb.repos.pausePoints.get(added.body.id)!.fired_at).not.toBeNull();

    // The run finishes its own task; a new one answers 409.
    const d = await create('D');
    const own = await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token);
    expect(own.body.task?.id).toBe(c.id);
    expect((await act(c, 'review', run.token)).status).toBe(200);
    const next = await call<{ error: { code: string } }>('GET', '/projects/pause/tasks/next', undefined, run.token);
    expect(next.status).toBe(409);
    expect(next.body.error.code).toBe('project_paused');
    expect((await act(d, 'start', run.token)).status).toBe(409);

    // "Resume now" resumes the project and the one-shot point does not fire again.
    const answered = await call<InboxItem>('POST', `/inbox/${item!.id}/answer`, { option: 'resume' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(status()).toBe('active');
    await act(c, 'verify');
    expect(status()).toBe('active');
  });

  it('after a milestone (key), on review, resuming resolves the question; delete; validation', async () => {
    const m = (await call<{ id: string; key: string }>('POST', '/projects/pause/milestones', { title: 'MVP' })).body;
    const [a, b] = [await create('A', { milestone_id: m.id }), await create('B', { milestone_id: m.id })];
    expect((await call('POST', '/projects/pause/pause-points', { after_milestone: m.key })).status).toBe(201);
    for (const s of ['start', 'review', 'verify']) await act(a, s);
    expect(status()).toBe('active');
    for (const s of ['start', 'review', 'verify']) await act(b, s);
    expect(status()).toBe('paused');
    expect(pauseItems()[0]!.title).toBe(`Paused: after milestone ${m.key} (MVP) — check and resume`);
    expect((await call('POST', '/projects/pause/resume')).status).toBe(200);
    expect(pauseItems()[0]!.status).toBe('resolved');

    const c = await create('C');
    const onReview = await call<PausePoint>('POST', '/projects/pause/pause-points', {
      after_tasks: [c.key],
      on: 'review',
    });
    expect(onReview.body.label).toBe(`after ${c.key} reach review`);
    expect((await call('DELETE', `/projects/pause/pause-points/${onReview.body.id}`)).status).toBe(200);
    for (const s of ['start', 'review']) await act(c, s);
    expect(status()).toBe('active');

    expect((await call('POST', '/projects/pause/pause-points', {})).status).toBe(400);
    expect((await call('POST', '/projects/pause/pause-points', { after_tasks: ['PAU-99'] })).status).toBe(404);
    expect((await call('POST', '/projects/pause/pause-points', { after_milestone: 'M9' })).status).toBe(404);
    expect((await call('DELETE', `/projects/pause/pause-points/${onReview.body.id}`)).status).toBe(404);
  });

  it('focus: while pending only the trigger tasks and the allowlist are offered', async () => {
    const [a, b, c] = [
      await create('A', { priority: 3 }),
      await create('B', { priority: 0 }),
      await create('C', { priority: 0 }),
    ];
    const run = devRun();
    // Without focus the higher-priority B comes first.
    expect((await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token)).body.task?.id).toBe(b.id);
    await call('POST', '/projects/pause/pause-points', { after_tasks: [a.key], focus: true, allow: [c.key] });
    const offered = (await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token)).body.task?.id;
    expect([a.id, c.id]).toContain(offered);
    expect(offered).not.toBe(b.id);
  });

  it('next-mode names pending points and, once fired, the point that paused the project (task VM-175)', async () => {
    const [a, b] = [await create('A'), await create('B')];
    const none = await call<NextModeView>('GET', '/projects/pause/next-mode');
    expect(none.body.pause).toBeUndefined();
    await call('POST', '/projects/pause/pause-points', { after_tasks: [a.key], focus: true });
    await call('POST', '/projects/pause/pause-points', { after_tasks: [b.key] });
    const pendingView = await call<NextModeView>('GET', '/projects/pause/next-mode');
    expect(pendingView.body.pause).toMatchObject({
      paused_by: null,
      pending: [
        { label: `after ${a.key} done`, focus: true },
        { label: `after ${b.key} done`, focus: false },
      ],
    });
    for (const s of ['start', 'review', 'verify']) await act(a, s);
    expect(status()).toBe('paused');
    const fired = await call<NextModeView>('GET', '/projects/pause/next-mode');
    expect(fired.body.pause).toMatchObject({
      paused_by: `after ${a.key} done`,
      pending: [{ label: `after ${b.key} done` }],
    });
    // Paused by hand after a resume: no pause point named.
    await call('POST', '/projects/pause/resume', {});
    await call('POST', '/projects/pause/pause', {});
    expect(status()).toBe('paused');
    expect((await call<NextModeView>('GET', '/projects/pause/next-mode')).body.pause?.paused_by).toBeNull();
  });
});
