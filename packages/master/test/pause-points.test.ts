// Pause points (task VM-95): opt-in — without one nothing pauses; after tasks (done or review) or a milestone the
// project pauses, a question asks to resume ("Resume now" resumes; resuming resolves it); focus gives out only the
// trigger's tasks (+ allow) while pending. Paused stops only automatic run starts (VM-939): a running run keeps working
// and takes new tasks, and no task, inbox, memory, config or manual run call answers 409 project_paused.
import type {
  InboxItem,
  NextModeView,
  PausePoint,
  Project,
  ProjectArchive,
  ProjectImportResult,
  Task,
  TaskNext,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { pauseFocus } from '../src/projects/pause-points.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

const boot = async () => {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
};

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  await boot();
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

  it('after tasks done: pauses, asks to resume; a running run keeps working and takes new tasks; Resume now resumes', async () => {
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

    // The run finishes its own task and takes the next one (VM-939: paused stops only automatic starts).
    const d = await create('D');
    const own = await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token);
    expect(own.body.task?.id).toBe(c.id);
    expect((await act(c, 'review', run.token)).status).toBe(200);
    const next = await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body.task?.id).toBe(d.id);
    expect((await act(d, 'start', run.token)).status).toBe(200);
    expect((await act(d, 'review', run.token)).status).toBe(200);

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

  it('on review: a verified task that waits for the owner counts, on done it does not (VM-2411)', async () => {
    const [a, b] = [await create('A', { owner_review: true }), await create('B')];
    const after_tasks = [a.key, b.key];
    const add = async (extra: object) =>
      (await call<PausePoint>('POST', '/projects/pause/pause-points', { after_tasks, ...extra })).body;
    const onReview = await add({ on: 'review', recurring: true });
    const onDone = await add({ on: 'done' });
    const firedAt = (p: PausePoint) => mdb.repos.pausePoints.get(p.id)!.fired_at;
    for (const s of ['start', 'review', 'verify']) await act(a, s);
    expect(mdb.repos.tasks.get(a.id)!.status).toBe('verified');
    await act(b, 'start');
    expect(status()).toBe('active');
    await act(b, 'review');
    expect(status()).toBe('paused');
    expect(firedAt(onReview)).not.toBeNull();

    // Verifying B changes nothing for the recurring point: its condition never stopped holding.
    expect((await call('POST', '/projects/pause/resume')).status).toBe(200);
    await act(b, 'verify');
    expect(mdb.repos.tasks.get(b.id)!.status).toBe('done');
    expect(status()).toBe('active');
    expect(firedAt(onDone)).toBeNull(); // A still waits for the approval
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

  it.each([false, true])('focus ends when the point fires (recurring: %s, VM-2311)', async (recurring) => {
    const m = (await call<{ id: string; key: string }>('POST', '/projects/pause/milestones', { title: 'MVP' })).body;
    const inside = await create('last of the MVP', { milestone_id: m.id });
    const outside = await create('outside', { priority: 0 });
    const run = devRun();
    const offered = async () =>
      (await call<TaskNext>('GET', '/projects/pause/tasks/next', undefined, run.token)).body.task?.id;
    await call('POST', '/projects/pause/pause-points', { after_milestone: m.key, focus: true, recurring });
    expect(await offered()).toBe(inside.id);

    await act(inside, 'done');
    expect(status()).toBe('paused');
    await call('POST', '/projects/pause/resume');
    expect(await offered()).toBe(outside.id);
    mdb.repos.runs.update(run.id, { status: 'succeeded' });
    expect((await call<NextModeView>('GET', '/projects/pause/next-mode')).body.mode).toBe('dev');

    // The condition stops holding: a recurring focus is back, a one-time point is over.
    const more = await create('more of the MVP', { milestone_id: m.id, priority: 3 });
    mdb.repos.runs.update(run.id, { status: 'running' });
    expect(await offered()).toBe(recurring ? more.id : outside.id);
  });

  it('a recurring focus after a task in review rests until the task is sent back (VM-2311)', async () => {
    const [a, b] = [await create('A', { priority: 3 }), await create('B', { priority: 0 })];
    await call('POST', '/projects/pause/pause-points', {
      after_tasks: [a.key],
      on: 'review',
      focus: true,
      recurring: true,
    });
    const focus = () => pauseFocus(mdb.repos, project.id, 'dev');
    expect([...focus()!]).toEqual([a.id]);
    for (const s of ['start', 'review']) await act(a, s);
    expect(focus()).toBeNull();
    mdb.repos.tasks.update(a.id, { status: 'ready' });
    expect([...focus()!]).toEqual([a.id]);
    expect(focus()!.has(b.id)).toBe(false);
  });

  it.each(['delete', 'undo'])('a milestone that goes (%s) takes its pending points with it (VM-2386)', async (how) => {
    // Another actor's: the undo takes back only what the controller did.
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const m = (await call<{ id: string; key: string }>('POST', '/projects/pause/milestones', { title: 'MVP' }, ctl))
      .body;
    const other = (await call<{ key: string }>('POST', '/projects/pause/milestones', { title: 'Next' })).body;
    await create('other ready work');
    await call('POST', '/projects/pause/pause-points', { after_milestone: m.key, focus: true });
    await call('POST', '/projects/pause/pause-points', { after_milestone: m.key, focus: true, recurring: true });
    await call('POST', '/projects/pause/pause-points', { after_milestone: other.key });
    const mode = async () => (await call<NextModeView>('GET', '/projects/pause/next-mode')).body.mode;
    expect(await mode()).toBeNull();
    if (how === 'delete') await call('DELETE', `/projects/pause/milestones/${m.key}`);
    else {
      const { actor, at: since } = mdb.repos.history.list('milestone', m.id)[0]!;
      const undone = await call('POST', '/history/undo', { actor, since, dry_run: false });
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    }
    expect(mdb.repos.milestones.get(m.id)).toBeUndefined();
    expect(mdb.repos.pausePoints.list(project.id).map((p) => p.label)).toEqual([`after milestone ${other.key} (Next)`]);
    expect(await mode()).toBe('dev');
    expect(status()).toBe('active');
    // Removed by who removed the milestone.
    const removed = mdb.repos.events.list({ limit: 200 }).filter((e) => e.type === 'pause_point.deleted');
    expect(removed.map((e) => e.actor)).toEqual(['owner', 'owner']);
  });

  it('a focused point left by an earlier milestone delete holds nothing (VM-2386)', async () => {
    const m = (await call<{ id: string; key: string }>('POST', '/projects/pause/milestones', { title: 'MVP' })).body;
    await call('POST', '/projects/pause/pause-points', { after_milestone: m.key, focus: true });
    expect(pauseFocus(mdb.repos, project.id, 'dev')).toEqual(new Set());
    mdb.repos.milestones.delete(m.id); // no event: as an older version left it
    expect(mdb.repos.pausePoints.list(project.id)).toHaveLength(1);
    expect(pauseFocus(mdb.repos, project.id, 'dev')).toBeNull();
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

describe('a recurring pause point fires only when its condition turns true (VM-2244)', () => {
  const restart = async () => {
    await app.close();
    await boot();
  };
  /** A milestone with one open task; `finish` marks it done. */
  const oneTaskMilestone = async () => {
    const m = (await call<{ id: string; key: string }>('POST', '/projects/pause/milestones', { title: 'MVP' })).body;
    const t = await create('last one', { milestone_id: m.id });
    return { m, finish: () => act(t, 'done') };
  };
  const addPoint = async (key: string) => {
    const res = await call('POST', '/projects/pause/pause-points', { after_milestone: key, recurring: true });
    expect(res.status).toBe(201);
  };

  it('a master restart does not fire a point that held before it; the next time does', async () => {
    const { m, finish } = await oneTaskMilestone();
    await addPoint(m.key);
    await finish();
    expect(status()).toBe('paused');
    await call('POST', '/projects/pause/resume');

    await restart();
    const next = await create('unrelated work');
    expect(status()).toBe('active');

    // The condition stops holding (a new task in the milestone) and turns true again.
    const more = await create('more', { milestone_id: m.id });
    await act(next, 'done');
    expect(status()).toBe('active');
    await act(more, 'done');
    expect(status()).toBe('paused');
  });

  it('a point not reached before the restart fires when it is reached after it', async () => {
    const { m, finish } = await oneTaskMilestone();
    await addPoint(m.key);
    await restart();
    await finish();
    expect(status()).toBe('paused');
  });

  it.each([false, true])('a point added while its condition holds waits (restart between: %s)', async (restarted) => {
    const { m, finish } = await oneTaskMilestone();
    await finish();
    await addPoint(m.key);
    if (restarted) await restart();
    await create('unrelated work');
    expect(status()).toBe('active');
    expect(mdb.repos.pausePoints.list(project.id).map((p) => p.fired_at)).toEqual([null]);
  });

  it('an imported project does not fire a point that held in its source', async () => {
    const { m, finish } = await oneTaskMilestone();
    await finish();
    await addPoint(m.key);
    const archive = (await call<ProjectArchive>('GET', '/projects/pause/export')).body;
    const res = await call<ProjectImportResult>('POST', '/projects/import', { archive, name: 'Copy' });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const copy = res.body.project!;
    expect((await call('POST', '/projects/copy/resume')).status).toBe(200);
    await call('POST', '/projects/copy/tasks', { title: 'unrelated work' });
    expect(mdb.repos.pausePoints.list(copy.id).map((p) => p.fired_at)).toEqual([null]);
    expect(mdb.repos.projects.get(copy.id)!.status).toBe('active');
  });
});

describe('a paused project refuses nothing but automatic starts (VM-939)', () => {
  it('task, handoff, inbox, memory, config and run calls of a run, a controller and the owner never answer project_paused', async () => {
    const [a, b] = [await create('A'), await create('B')];
    expect((await call('POST', '/projects/pause/pause')).status).toBe(200);
    expect(status()).toBe('paused');
    const run = devRun();
    const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
    const calls: { who: string; method: 'GET' | 'POST'; url: string; body?: object; bearer: string }[] = [
      { who: 'run', method: 'GET', url: '/projects/pause/tasks/next', bearer: run.token },
      { who: 'run', method: 'POST', url: `/tasks/${a.key}/start`, body: {}, bearer: run.token },
      { who: 'run', method: 'POST', url: `/tasks/${a.key}/handoff`, body: { text: 'done: x' }, bearer: run.token },
      { who: 'run', method: 'POST', url: `/tasks/${a.key}/review`, body: {}, bearer: run.token },
      {
        who: 'run',
        method: 'POST',
        url: '/projects/pause/tasks',
        body: { title: 'Found on the way' },
        bearer: run.token,
      },
      {
        who: 'run',
        method: 'POST',
        url: '/projects/pause/memory',
        body: { kind: 'fact', title: 'A fact' },
        bearer: run.token,
      },
      {
        who: 'run',
        method: 'POST',
        url: '/inbox',
        body: { type: 'question', title: 'Which one?', options: [{ key: 'a', label: 'A' }], default_option: 'a' },
        bearer: run.token,
      },
      { who: 'controller', method: 'POST', url: `/tasks/${b.key}/start`, body: {}, bearer: controller },
      { who: 'controller', method: 'POST', url: `/tasks/${b.key}/review`, body: {}, bearer: controller },
      { who: 'controller', method: 'GET', url: '/inbox?project=pause', bearer: controller },
      { who: 'owner', method: 'POST', url: '/projects/pause/tasks', body: { title: 'Owner task' }, bearer: owner },
      { who: 'owner', method: 'GET', url: '/config', bearer: owner },
      { who: 'owner', method: 'POST', url: '/projects/pause/runs', body: { mode: 'dev' }, bearer: owner },
      { who: 'controller', method: 'POST', url: '/projects/pause/runs', body: { mode: 'test' }, bearer: controller },
    ];
    for (const c of calls) {
      const res = await call<{ error?: { code: string } }>(c.method, c.url, c.body, c.bearer);
      expect(res.body.error?.code, `${c.who} ${c.method} ${c.url}: ${JSON.stringify(res.body)}`).not.toBe(
        'project_paused',
      );
      // Runs cannot start without a node here; every other call succeeds.
      if (!c.url.endsWith('/runs')) expect(res.status, `${c.who} ${c.method} ${c.url}`).toBeLessThan(300);
    }
    expect(mdb.repos.tasks.get(a.id)!.status).toBe('review');
    expect(mdb.repos.tasks.get(b.id)!.status).toBe('review');
    // The controller side: a run's request to the controller and the owner's "discuss" of an item reach it (here no
    // node can run its session, so they may fail on placement, never on the pause).
    const request = await call<{ id?: string; error?: { code: string } }>(
      'POST',
      `/runs/${run.id}/controller-request`,
      { summary: 'Cancel B: A covers it' },
      run.token,
    );
    expect(request.body.error?.code, JSON.stringify(request.body)).not.toBe('project_paused');
    const question = mdb.repos.inbox.list({ project_id: project.id, status: 'open' })[0]!;
    const discuss = await call<{ error?: { code: string } }>('POST', `/inbox/${question.id}/discuss`, {});
    expect(discuss.body.error?.code, JSON.stringify(discuss.body)).not.toBe('project_paused');
  });
});
