// Bugs found by testing session 2026-11-25 (6), fixed in the next dev session:
// - task 126: run tokens can PATCH owner-only task fields and create tasks with any `source`
// - task 127: stale inbox items stay open after the task leaves `blocked` / `verified`
// - task 128: bulk create op reported as failed although the task was created; duplicate `ref` aliases
// - task 129: labels/model_override/handoff/assumptions bypass the free-text control-character and length rules
// - task 130: repo paths inside `.git` and nested repo paths are accepted
import type { Project, Task, TaskBulkResult } from '@vibem/shared';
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
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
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

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
async function call<T = Record<string, unknown>>(method: Method, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const add = async (payload: object, bearer = owner) => {
  const r = await call<Task>('POST', `/projects/sync-music/tasks`, payload, bearer);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const act = (key: string, action: string, bearer = owner, note?: string) =>
  call<Task>('POST', `/tasks/${key}/${action}`, note ? { note } : {}, bearer);
function runToken(mode: 'dev' | 'test') {
  const run = mdb.repos.runs.create({ project_id: project.id, mode, provider: 'claude', model: 'm', effort: 'low' });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
const openInbox = (taskId: string) =>
  mdb.repos.inbox.list({}).filter((i) => i.status === 'open' && i.task_ids.includes(taskId));

describe('run role rules on task fields (task 126)', () => {
  it('a dev run cannot switch off owner_review or raise max_attempts', async () => {
    const dev = runToken('dev');
    const t = await add({ title: 'gated', owner_review: true, max_attempts: 2 });
    const r = await call<Task>('PATCH', `/tasks/${t.key}`, { owner_review: false, max_attempts: 999 }, dev);
    expect(r.status).toBe(403);
    const after = (await call<Task>('GET', `/tasks/${t.key}`)).body;
    expect(after).toMatchObject({ owner_review: true, max_attempts: 2 });
  });

  it('run-created tasks get source agent (dev) / test (test run) whatever the body says', async () => {
    const dev = runToken('dev');
    for (const source of ['test', 'project:other', 'external:github']) {
      const r = await call<Task>('POST', '/projects/sync-music/tasks', { title: 'x', source }, dev);
      if (r.status === 201) expect(r.body.source).toBe('agent');
      else expect(r.status).toBe(400);
    }
  });
});

describe('inbox items follow the task (task 127)', () => {
  it('owner reopen of a blocked task resolves its blocked inbox item', async () => {
    const t = await add({ title: 'b' });
    expect((await act(t.key, 'block', owner, 'need creds')).status).toBe(200);
    expect(openInbox(t.id)).toHaveLength(1);
    expect((await act(t.key, 'reopen')).status).toBe(200);
    expect(openInbox(t.id)).toHaveLength(0);
  });

  it('a test run rejecting a verified task resolves the approval item', async () => {
    const t = await add({ title: 'v', owner_review: true });
    await act(t.key, 'start');
    await act(t.key, 'review');
    // Started after the review: the work is in its checkout (VM-1962).
    const test = runToken('test');
    expect((await act(t.key, 'verify', test)).body.status).toBe('verified');
    expect(openInbox(t.id).map((i) => i.type)).toEqual(['approval']);
    expect((await act(t.key, 'reject', test, 'regressed')).body.status).toBe('ready');
    expect(openInbox(t.id)).toHaveLength(0);
  });
});

describe('bulk op atomicity (task 128)', () => {
  it('a create op whose forward dependency fails creates nothing', async () => {
    const ops = [
      { op: 'create', project_id: project.id, ref: 'C1', task: { title: 'c1', depends_on: ['C2'] } },
      { op: 'create', project_id: project.id, ref: 'C2', task: { title: 'c2', depends_on: ['C1'] } },
    ];
    const r = await call<TaskBulkResult>('POST', '/tasks/bulk', { ops });
    expect(r.status).toBe(200);
    const failed = r.body.results.filter((x) => !x.ok);
    // c1 fails on the cycle; c2 asked for c1, which was rolled back → dependency_failed (task 186).
    expect(failed).toHaveLength(2);
    const list = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    // A failed op must leave nothing behind.
    expect(list).toHaveLength(0);
  });

  it('a duplicate ref alias in one request is rejected', async () => {
    const ops = [
      { op: 'create', project_id: project.id, ref: 'X', task: { title: 'first' } },
      { op: 'create', project_id: project.id, ref: 'X', task: { title: 'second' } },
    ];
    const r = await call<TaskBulkResult>('POST', '/tasks/bulk', { ops });
    expect(r.status === 400 || r.body.results[1]?.ok === false).toBe(true);
  });

  // task 186 (testing session 2026-11-25, 7): the ok op's result still listed the dependency on the task that was
  // deleted again when its own deferred dependency failed. Now an op that asked for a rolled-back alias fails too
  // (`dependency_failed`) and every remaining ok result is re-read after the rollbacks.
  it('results of ok ops reflect the final state after failed ops were rolled back (task 186)', async () => {
    const existing = await add({ title: 'existing' });
    const ops = [
      { op: 'create', project_id: project.id, task: { title: 'independent' } },
      { op: 'create', project_id: project.id, ref: 'C1', task: { title: 'c1', depends_on: ['C2'] } },
      { op: 'create', project_id: project.id, ref: 'C2', task: { title: 'c2', depends_on: ['C1'] } },
      { op: 'create', project_id: project.id, ref: 'C3', task: { title: 'c3', depends_on: ['C2'] } },
      { op: 'update', id: existing.key, patch: { depends_on: ['C1'] } },
    ];
    const r = await call<TaskBulkResult>('POST', '/tasks/bulk', { ops });
    expect(r.status).toBe(200);
    const [ind, c1, c2, c3, upd] = r.body.results;
    expect(ind?.ok).toBe(true);
    expect(c1?.ok).toBe(false);
    expect(c2).toMatchObject({ ok: false, error: { code: 'dependency_failed' } });
    expect(c3).toMatchObject({ ok: false, error: { code: 'dependency_failed' } });
    expect(upd?.ok).toBe(true);
    for (const res of r.body.results) {
      if (!res.ok || !res.task) continue;
      const stored = (await call<Task>('GET', `/tasks/${res.task.key}`)).body;
      expect(res.task.depends_on).toEqual(stored.depends_on);
    }
    const list = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items ?? [];
    expect(list.map((t) => t.title)).not.toEqual(expect.arrayContaining(['c1']));
    expect(list.map((t) => t.title)).not.toEqual(expect.arrayContaining(['c2']));
    expect(list.map((t) => t.title)).not.toEqual(expect.arrayContaining(['c3']));
  });
});

describe('free-text hygiene beyond names/titles/bodies (task 129)', () => {
  it('labels reject control characters and are length-limited', async () => {
    const r1 = await call('POST', '/projects/sync-music/tasks', { title: 't', labels: ['a\u001b[31mred'] });
    expect(r1.status).toBe(400);
    const r2 = await call('POST', '/projects/sync-music/tasks', { title: 't', labels: ['x'.repeat(5000)] });
    expect(r2.status).toBe(400);
  });

  it('handoff and assumption texts reject escape sequences like other bodies', async () => {
    const dev = runToken('dev');
    const t = await add({ title: 't' });
    expect((await call('POST', `/tasks/${t.key}/handoff`, { text: 'x\u001b[2J' }, dev)).status).toBe(400);
    expect((await call('POST', `/tasks/${t.key}/assumptions`, { text: 'x\u001b[2J' }, dev)).status).toBe(400);
  });
});

describe('repo paths (task 130)', () => {
  it('rejects repo paths inside .git and nested repo paths', async () => {
    for (const repos of [
      [{ name: 'code', role: 'code', path: '.git' }],
      [{ name: 'code', role: 'code', path: '.git/hooks' }],
      [{ name: 'code', role: 'code', path: 'x/.git' }],
      [
        { name: 'c1', role: 'code', path: 'a' },
        { name: 'c2', role: 'code', path: 'a/b' },
      ],
    ]) {
      const r = await call('POST', '/projects', { name: `p ${repos[0]?.path}`, repos });
      expect(r.status, JSON.stringify(repos)).toBe(400);
    }
  });
});
