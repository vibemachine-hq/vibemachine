// Cross-project requests (task 22, SPEC §4.3): `POST /projects/:id/requests` creates a `request` task in the target
// project (source `project:<from>`) and sets the calling task to `waiting`; done → delivery note + back to `ready`,
// cancelled/deleted → back to `ready` with a note. Two-project integration test over the HTTP API.
import type { CrossProjectRequestResult, Project, Task, TaskNext } from '@vibem/shared';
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
let app1: Project;
let lib: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app1 = mdb.repos.projects.create({ slug: 'sync-app', name: 'Sync App' });
  lib = mdb.repos.projects.create({ slug: 'sync-lib', name: 'Sync Lib' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  // A run steered off its task hears it in a `setImmediate` of the app, which reads the database.
  await new Promise((r) => setImmediate(r));
  await app.close();
  mdb.close();
});

function runToken(project: Project, mode: 'dev' | 'test' = 'dev'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const getTask = async (key: string) => (await call<Task>('GET', `/tasks/${key}`)).body;
type ErrorBody = { error: { code: string; message: string } };

async function startedTask(dev: string, title = 'needs lib feature'): Promise<Task> {
  const t = (await call<Task>('POST', '/projects/sync-app/tasks', { title }, dev)).body;
  expect((await call('POST', `/tasks/${t.key}/start`, undefined, dev)).status).toBe(200);
  return t;
}

describe('cross-project requests', () => {
  it('a run files a request: request task in the target, caller waits, done delivers the note and frees it', async () => {
    const dev = runToken(app1);
    const caller = await startedTask(dev);
    const res = await call<CrossProjectRequestResult>(
      'POST',
      '/projects/sync-app/requests',
      {
        to_project: 'sync-lib',
        title: 'Export a parse() helper',
        description: 'We need parse(text) → AST.',
        acceptance: ['parse is exported'],
        priority: 1,
        ref_task: caller.key,
      },
      dev,
    );
    expect(res.status).toBe(201);
    const { request, waiting } = res.body;
    expect(request).toMatchObject({
      project_id: lib.id,
      type: 'request',
      source: `project:${app1.id}`,
      status: 'ready',
      priority: 1,
      acceptance: ['parse is exported'],
    });
    expect(request.key.startsWith(lib.key_prefix)).toBe(true);
    expect(request.description).toContain(`Requested by project Sync App (sync-app), task ${caller.key}`);
    expect(request.description).toContain('We need parse(text)');
    expect(waiting).toMatchObject({ id: caller.id, status: 'waiting', waiting_on: request.id });

    // The waiting task is not picked; the request is picked in the target project.
    const nextApp = (await call<TaskNext>('GET', '/projects/sync-app/tasks/next', undefined, runToken(app1))).body;
    expect(nextApp.task).toBeNull();
    const libDev = runToken(lib);
    const nextLib = (await call<TaskNext>('GET', '/projects/sync-lib/tasks/next', undefined, libDev)).body;
    expect(nextLib.task?.key).toBe(request.key);

    // The target project works the request: dev → review, test → verify (done) with a delivery note.
    await call('POST', `/tasks/${request.key}/start`, undefined, libDev);
    await call('POST', `/tasks/${request.key}/handoff`, { text: 'parse() exported from src/index.ts' }, libDev);
    await call('POST', `/tasks/${request.key}/review`, undefined, libDev);
    expect((await getTask(caller.key)).status).toBe('waiting');
    const verified = await call<Task>(
      'POST',
      `/tasks/${request.key}/verify`,
      { note: 'parse() is exported, tests pass' },
      runToken(lib, 'test'),
    );
    expect(verified.body.status).toBe('done');

    const freed = await getTask(caller.key);
    expect(freed).toMatchObject({ status: 'ready', waiting_on: null });
    expect(freed.handoff).toBe(`Request ${request.key} delivered: parse() is exported, tests pass`);
    const nextAgain = (await call<TaskNext>('GET', '/projects/sync-app/tasks/next', undefined, runToken(app1))).body;
    expect(nextAgain.task?.key).toBe(caller.key);
  });

  it('without a note the request handoff is the delivery note; the caller handoff is kept below it', async () => {
    const dev = runToken(app1);
    const caller = await startedTask(dev);
    await call('POST', `/tasks/${caller.key}/handoff`, { text: 'half done; blocked on lib' }, dev);
    const { request } = (
      await call<CrossProjectRequestResult>(
        'POST',
        '/projects/sync-app/requests',
        { to_project: lib.id, title: 'x', ref_task: caller.id },
        dev,
      )
    ).body;
    const libCtl = tokens.create({ scope: `controller:${lib.id}` }).secret;
    expect((await call('POST', `/tasks/${request.key}/handoff`, { text: 'shipped in v2' }, libCtl)).status).toBe(200);
    expect((await call('POST', `/tasks/${request.key}/done`)).status).toBe(200);
    expect((await getTask(caller.key)).handoff).toBe(
      `Request ${request.key} delivered: shipped in v2\n\nhalf done; blocked on lib`,
    );
  });

  it('cancelled or deleted requests free the caller with a note', async () => {
    const dev = runToken(app1);
    const a = await startedTask(dev, 'a');
    const b = (await call<Task>('POST', '/projects/sync-app/tasks', { title: 'b' })).body;
    const ra = (
      await call<CrossProjectRequestResult>('POST', '/projects/sync-app/requests', {
        to_project: 'sync-lib',
        title: 'ra',
        ref_task: a.key,
      })
    ).body.request;
    const rb = (
      await call<CrossProjectRequestResult>('POST', '/projects/sync-app/requests', {
        to_project: 'sync-lib',
        title: 'rb',
        ref_task: b.key,
      })
    ).body.request;
    expect((await getTask(b.key)).status).toBe('waiting');

    await call('POST', `/tasks/${ra.key}/cancel`, { note: 'out of scope' });
    const freedA = await getTask(a.key);
    expect(freedA.status).toBe('ready');
    expect(freedA.handoff).toMatch(new RegExp(`^Request ${ra.key} was cancelled: out of scope`));

    expect((await call('DELETE', `/tasks/${rb.key}`)).status).toBe(200);
    const freedB = await getTask(b.key);
    expect(freedB).toMatchObject({ status: 'ready', waiting_on: null });
    expect(freedB.handoff).toMatch(/was deleted/);
  });

  it('a request without ref_task only creates the request task', async () => {
    const ctl = tokens.create({ scope: `controller:${app1.id}` }).secret;
    const res = await call<CrossProjectRequestResult>(
      'POST',
      '/projects/sync-app/requests',
      { to_project: 'sync-lib', title: 'docs please' },
      ctl,
    );
    expect(res.status).toBe(201);
    expect(res.body.waiting).toBeNull();
    expect(res.body.request).toMatchObject({ project_id: lib.id, source: `project:${app1.id}` });
  });

  it('validates the target, the calling task and the caller scope', async () => {
    const dev = runToken(app1);
    const own = await startedTask(dev);
    const libTask = (await call<Task>('POST', '/projects/sync-lib/tasks', { title: 'lib task' })).body;
    const post = (body: object, bearer = dev, from = 'sync-app') =>
      call<ErrorBody>('POST', `/projects/${from}/requests`, body, bearer);

    expect((await post({ to_project: 'nope', title: 'x' })).status).toBe(404);
    expect((await post({ to_project: 'sync-app', title: 'x' })).status).toBe(400);
    expect((await post({ to_project: 'sync-lib', title: 'x', ref_task: libTask.key })).status).toBe(400);
    expect((await post({ to_project: 'sync-lib', title: 'x\u001b[2J' })).status).toBe(400);
    // A run of sync-app cannot file requests on behalf of sync-lib.
    expect((await post({ to_project: 'sync-app', title: 'x' }, dev, 'sync-lib')).status).toBe(403);
    // A task already waiting (or done) cannot wait again.
    await post({ to_project: 'sync-lib', title: 'first', ref_task: own.key });
    const again = await post({ to_project: 'sync-lib', title: 'second', ref_task: own.key });
    expect(again.status).toBe(409);
    // Archived targets take no requests.
    mdb.repos.projects.update(lib.id, { status: 'archived' });
    expect((await post({ to_project: 'sync-lib', title: 'x' })).status).toBe(409);
    // Nothing half-created: only the one successful request exists in sync-lib.
    const libTasks = (await call<{ items: Task[] }>('GET', '/projects/sync-lib/tasks')).body.items;
    expect(libTasks.filter((t) => t.type === 'request').map((t) => t.title)).toEqual(['first']);
  });

  it('a project in the trash takes no requests and no bulk ops (VM-2360)', async () => {
    const dev = runToken(app1);
    const own = await startedTask(dev);
    const libTask = (await call<Task>('POST', '/projects/sync-lib/tasks', { title: 'lib task' })).body;
    mdb.repos.projects.update(lib.id, { status: 'deleted' });
    const res = await call<{ error: { details: { reason: string } } }>(
      'POST',
      '/projects/sync-app/requests',
      { to_project: 'sync-lib', title: 'x', ref_task: own.key },
      dev,
    );
    expect([res.status, res.body.error.details.reason]).toEqual([409, 'project_deleted']);
    expect((await getTask(own.key)).status).toBe('in_progress');

    const bulk = await call<{ results: { ok: boolean; error?: { code: string } }[] }>(
      'POST',
      '/tasks/bulk',
      {
        ops: [
          { op: 'create', project_id: lib.id, task: { title: 'x' } },
          { op: 'update', id: libTask.id, patch: { title: 'y' } },
          { op: 'delete', id: libTask.id },
          { op: 'create', project_id: app1.id, task: { title: 'goes on' } },
        ],
      },
      tokens.create({ scope: 'controller:global' }).secret,
    );
    expect(bulk.body.results.map((r) => r.error?.code ?? r.ok)).toEqual(['conflict', 'conflict', 'conflict', true]);
    expect(mdb.repos.tasks.list(lib.id).map((t) => t.title)).toEqual(['lib task']);
  });

  it('only the run that holds a task lets it wait; a controller may, and the run is told (VM-2360)', async () => {
    const holder = runToken(app1);
    const own = await startedTask(holder);
    const ask = (bearer: string) =>
      call<ErrorBody>(
        'POST',
        '/projects/sync-app/requests',
        { to_project: 'sync-lib', title: 'x', ref_task: own.key },
        bearer,
      );
    const refused = await ask(runToken(app1));
    expect([refused.status, refused.body.error.code]).toEqual([409, 'taken_by_run']);
    expect(mdb.repos.tasks.list(lib.id)).toEqual([]);
    expect((await getTask(own.key)).status).toBe('in_progress');

    expect((await ask(tokens.create({ scope: `controller:${app1.id}` }).secret)).status).toBe(201);
    expect((await getTask(own.key)).status).toBe('waiting');
    const run = mdb.repos.runs.list({ project_id: app1.id }).find((r) => r.task_ids.includes(own.id))!;
    expect(run.stamps.withdrawn_task_ids).toEqual([own.id]);
  });

  it('requests count against the run tasks_created guard', async () => {
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/v1/config',
      headers: { authorization: `Bearer ${owner}` },
      payload: { guards: { run: { dev: { tasks_created: 1 } } } },
    });
    expect(patched.statusCode).toBe(200);
    const dev = runToken(app1);
    expect(
      (await call('POST', '/projects/sync-app/requests', { to_project: 'sync-lib', title: 'one' }, dev)).status,
    ).toBe(201);
    expect(
      (await call('POST', '/projects/sync-app/requests', { to_project: 'sync-lib', title: 'two' }, dev)).status,
    ).toBe(429);
  });
});
