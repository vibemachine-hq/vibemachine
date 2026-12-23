// Parent tasks are containers (task VM-108): a task with open subtasks is not given out by `task next`, a run cannot
// start it, nobody reviews or completes it (409 open_subtasks), a rejection of it costs no attempt, and it completes on
// its own when its last subtask settles (`review.complete_parent_on`: done | review).
import type { ActivityEvent, Project, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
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
  // One test session (the default is 2 since VM-1723): test runs keep the role test and claim nothing.
  mdb.repos.projects.update(project.id, { config_overrides: { workflow: { max_merge_test_runs: 1 } } } as never);
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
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
const add = async (payload: object) => {
  const r = await call<Task>('POST', '/projects/sync-music/tasks', payload);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
type ActResult = Task & { error?: { code: string; message: string; details: { subtasks: { key: string }[] } } };
const act = (key: string, action: string, bearer = owner, note?: string) =>
  call<ActResult>('POST', `/tasks/${key}/${action}`, note ? { note } : {}, bearer);
function runToken(mode: 'dev' | 'test') {
  const run = mdb.repos.runs.create({ project_id: project.id, mode, provider: 'claude', model: 'm', effort: 'low' });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
const next = async (bearer: string, mode = 'dev') =>
  (await call<TaskNext>('GET', `/projects/sync-music/tasks/next?mode=${mode}`, undefined, bearer)).body.task?.key ??
  null;
const status = (key: string) => mdb.repos.tasks.resolve(key)?.status;
/** dev run: start → review; test run: verify (→ done). */
async function finish(key: string) {
  const dev = runToken('dev');
  expect((await act(key, 'start', dev)).status).toBe(200);
  expect((await act(key, 'review', dev)).status).toBe(200);
  expect((await act(key, 'verify', runToken('test'))).status).toBe(200);
}

describe('parent tasks with open subtasks (task VM-108)', () => {
  it('task next skips the parent (higher priority) and gives out its subtasks; a run cannot start it', async () => {
    const parent = await add({ title: 'Rename everything', priority: 0 });
    await add({ title: 'Rename nodes', parent_id: parent.key, priority: 2 });
    await add({ title: 'Rename secrets', parent_id: parent.key, priority: 2 });
    const dev = runToken('dev');
    expect(await next(dev)).toBe('SM-2');
    const start = await act(parent.key, 'start', runToken('dev'));
    expect(start.status).toBe(409);
    expect(start.body.error).toMatchObject({ code: 'open_subtasks' });
    expect(start.body.error!.details.subtasks.map((t) => t.key)).toEqual(['SM-2', 'SM-3']);
    expect(status(parent.key)).toBe('ready');
    // A task without children is unaffected.
    const lone = await add({ title: 'Alone', priority: 0 });
    expect(await next(runToken('dev'))).toBe(lone.key);
  });

  it('review and complete of such a parent answer 409 open_subtasks, for runs and the owner alike', async () => {
    const parent = await add({ title: 'Parent' });
    await add({ title: 'Child', parent_id: parent.key });
    // Started by the owner before it was split.
    expect((await act(parent.key, 'start')).status).toBe(200);
    for (const [action, bearer] of [
      ['review', runToken('dev')],
      ['review', owner],
      ['done', owner],
    ] as const) {
      const res = await act(parent.key, action, bearer);
      expect(res.status, `${action}`).toBe(409);
      expect(res.body.error?.code).toBe('open_subtasks');
      expect(res.body.error?.message).toContain('SM-2 ready');
    }
    expect(status(parent.key)).toBe('in_progress');
  });

  it('a parent in review that gets a subtask leaves review without spending an attempt (VM-247)', async () => {
    const parent = await add({ title: 'Parent' });
    const dev = runToken('dev');
    await act(parent.key, 'start', dev);
    await act(parent.key, 'review', dev);
    // Split after it went to review (the VM-101 / VM-37 case): the parent goes back to ready, no attempt spent.
    const child = await add({ title: 'Late child', parent_id: parent.key });
    expect(mdb.repos.tasks.resolve(parent.key)).toMatchObject({ status: 'ready', attempts: 0 });
    const [moved] = mdb.repos.events.list({ type: 'task.updated', task_id: parent.id, limit: 1 }) as ActivityEvent[];
    expect(moved?.data).toMatchObject({ action: 'reopen_parent', from: 'review', to: 'ready' });
    expect(moved?.summary).toBe(`${parent.key}: review → ready (subtask ${child.key} is open)`);
    // A test run is never handed the parent (nor the ready subtask, VM-467); a dev run gets the subtask, not the parent.
    expect(await next(runToken('test'), 'test')).toBeNull();
    expect(await next(runToken('dev'))).toBe(child.key);
    // It returns to review on its own when the subtask is done (it has no acceptance: done).
    await finish(child.key);
    expect(status(parent.key)).toBe('done');
  });

  it('a verified parent loses its approval item when a subtask is added; moving a task under it counts too (VM-247)', async () => {
    const parent = await add({ title: 'Parent', owner_review: true, acceptance: ['works'] });
    const dev = runToken('dev');
    await act(parent.key, 'start', dev);
    await act(parent.key, 'review', dev);
    expect((await act(parent.key, 'verify', runToken('test'))).status).toBe(200);
    expect(status(parent.key)).toBe('verified');
    const approval = () =>
      mdb.repos.inbox.list({ project_id: project.id, status: 'open' }).filter((i) => i.type === 'approval');
    expect(approval()).toHaveLength(1);
    const other = await add({ title: 'Elsewhere' });
    expect((await call('PATCH', `/tasks/${other.key}`, { parent_id: parent.key })).status).toBe(200);
    expect(status(parent.key)).toBe('ready');
    expect(approval()).toEqual([]);
    // With acceptance of its own it goes back to review once the subtask is done.
    await finish(other.key);
    expect(status(parent.key)).toBe('review');
  });

  it('with complete_parent_on: review a rejected subtask takes its parent out of review again (VM-247)', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { review: { complete_parent_on: 'review' } } } as never);
    const parent = await add({ title: 'Parent' });
    const child = await add({ title: 'Child', parent_id: parent.key });
    const dev = runToken('dev');
    await act(child.key, 'start', dev);
    await act(child.key, 'review', dev);
    expect(status(parent.key)).toBe('review');
    expect((await act(child.key, 'reject', runToken('test'), 'broken')).status).toBe(200);
    expect(status(child.key)).toBe('ready');
    expect(status(parent.key)).toBe('ready');
    // A grandparent in review follows its parent out of review.
    const top = await add({ title: 'Top' });
    await act(top.key, 'start');
    await act(top.key, 'review');
    const mid = await add({ title: 'Mid' });
    await act(mid.key, 'start');
    await act(mid.key, 'review');
    await call('PATCH', `/tasks/${mid.key}`, { parent_id: top.key });
    expect(status(top.key)).toBe('review');
    await add({ title: 'Leaf', parent_id: mid.key });
    expect(status(mid.key)).toBe('ready');
    expect(status(top.key)).toBe('ready');
  });

  it('the parent completes on its own when its last subtask is done (cancelled ones do not count)', async () => {
    const parent = await add({ title: 'Parent' });
    await add({ title: 'A', parent_id: parent.key });
    await add({ title: 'B', parent_id: parent.key });
    await add({ title: 'C', parent_id: parent.key });
    expect((await act('SM-4', 'cancel')).status).toBe(200);
    await finish('SM-2');
    expect(status(parent.key)).toBe('ready');
    await finish('SM-3');
    expect(mdb.repos.tasks.resolve(parent.key)).toMatchObject({ status: 'done', done_at: expect.any(String) });
    const last = (mdb.repos.events.list({ type: 'task.updated', order: 'asc' }) as ActivityEvent[]).at(-1)!;
    expect(last).toMatchObject({ actor: 'system', task_id: parent.id });
    expect((last.data as { note: string }).note).toContain('All subtasks are done (last: SM-3)');
    // A dependent of the parent is workable now.
    const after = await add({ title: 'After', depends_on: [parent.key] });
    expect(await next(runToken('dev'))).toBe(after.key);
  });

  it('detaching the last open subtask completes the parent; all cancelled still leaves it alone (VM-1312)', async () => {
    const parent = await add({ title: 'Parent' });
    await add({ title: 'A', parent_id: parent.key });
    await add({ title: 'B', parent_id: parent.key });
    const leaving = await add({ title: 'C', parent_id: parent.key, status: 'backlog' });
    expect((await act('SM-3', 'cancel')).status).toBe(200);
    await finish('SM-2');
    expect(status(parent.key)).toBe('ready');
    expect((await call('PATCH', `/tasks/${leaving.key}`, { parent_id: null })).status).toBe(200);
    expect(status(parent.key)).toBe('done');
    const last = (mdb.repos.events.list({ type: 'task.updated', order: 'asc' }) as ActivityEvent[])
      .filter((e) => e.task_id === parent.id)
      .at(-1)!;
    expect((last.data as { note: string }).note).toContain(
      `All subtasks are done (the last open one, ${leaving.key}, was detached)`,
    );
    // Only cancelled ones left: the parent is left alone, as before.
    const lone = await add({ title: 'Lone parent' });
    const cancelled = await add({ title: 'Cancelled', parent_id: lone.key });
    const other = await add({ title: 'Open', parent_id: lone.key });
    expect((await act(cancelled.key, 'cancel')).status).toBe(200);
    expect((await call('PATCH', `/tasks/${other.key}`, { parent_id: null })).status).toBe(200);
    expect(status(lone.key)).toBe('ready');
  });

  it('moving the last open subtask under another parent completes the old one and reopens the new one (VM-1312)', async () => {
    const old = await add({ title: 'Old parent', acceptance: ['the parts fit together'] });
    const done = await add({ title: 'Done part', parent_id: old.key });
    const moving = await add({ title: 'Moving part', parent_id: old.key });
    await finish(done.key);
    expect(status(old.key)).toBe('ready');
    // The new parent is in review: an open subtask moved under it takes it out of review (VM-247).
    const target = await add({ title: 'New parent' });
    await act(target.key, 'start');
    await act(target.key, 'review');
    expect(status(target.key)).toBe('review');
    expect((await call('PATCH', `/tasks/${moving.key}`, { parent_id: target.key })).status).toBe(200);
    // Acceptance of its own: review, for a test run to verify.
    expect(status(old.key)).toBe('review');
    expect(status(target.key)).toBe('ready');
    const note = (mdb.repos.events.list({ type: 'task.updated', order: 'asc' }) as ActivityEvent[])
      .filter((e) => e.task_id === old.id)
      .map((e) => (e.data as { note?: string }).note)
      .find((n) => n?.startsWith('All subtasks'));
    expect(note).toBe(`All subtasks are settled (the last open one, ${moving.key}, moved under ${target.key}).`);
  });

  it.each(['single', 'bulk'] as const)(
    'deleting the last open subtask completes the parent (%s delete, VM-2242)',
    async (how) => {
      const top = await add({ title: 'Top' });
      const parent = await add({ title: 'Parent', parent_id: top.key });
      const done = await add({ title: 'Done part', parent_id: parent.key });
      const early = await add({ title: 'Dropped early', parent_id: parent.key });
      const last = await add({ title: 'Dropped last', parent_id: parent.key });
      const remove = async (task: Task) => {
        const res =
          how === 'single'
            ? await call('DELETE', `/tasks/${task.key}`)
            : await call('POST', '/tasks/bulk', { ops: [{ op: 'delete', id: task.id }] });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        if (how === 'bulk') expect(res.body.results).toMatchObject([{ ok: true }]);
      };
      await finish(done.key);
      await remove(early);
      expect(status(parent.key)).toBe('ready'); // one is still open
      await remove(last);
      expect(status(parent.key)).toBe('done');
      expect(status(top.key)).toBe('done');
      expect(await next(runToken('dev'))).toBeNull();
      const event = (mdb.repos.events.list({ type: 'task.updated', order: 'asc' }) as ActivityEvent[])
        .filter((e) => e.task_id === parent.id)
        .at(-1)!;
      expect(event.actor).toBe('system');
      expect((event.data as { note: string }).note).toBe(
        `All subtasks are done (the last open one, ${last.key}, was deleted).`,
      );
    },
  );

  it('deleting a subtask leaves the parent alone when it was settled already or nothing live is left (VM-2242)', async () => {
    const reopened = await add({ title: 'Reopened parent' });
    const a = await add({ title: 'A', parent_id: reopened.key });
    const b = await add({ title: 'B', parent_id: reopened.key });
    await finish(a.key);
    await finish(b.key);
    expect(status(reopened.key)).toBe('done');
    expect((await act(reopened.key, 'reopen', owner, 'more to do')).status).toBe(200);
    expect((await call('DELETE', `/tasks/${b.key}`)).status).toBe(200);
    expect(status(reopened.key)).toBe('ready');
    const lone = await add({ title: 'Lone parent' });
    const only = await add({ title: 'Only', parent_id: lone.key });
    expect((await call('DELETE', `/tasks/${only.key}`)).status).toBe(200);
    expect(status(lone.key)).toBe('ready');
  });

  it('a parent with acceptance of its own goes to review; grandparents follow', async () => {
    const top = await add({ title: 'Top' });
    const mid = await add({ title: 'Mid', parent_id: top.key, acceptance: ['the parts fit together'] });
    await add({ title: 'Leaf', parent_id: mid.key });
    await finish('SM-3');
    expect(status(mid.key)).toBe('review');
    expect(status(top.key)).toBe('ready');
    // The test run verifies the middle task's own acceptance; then the top completes.
    // One test run takes it and verifies it (VM-1772: next claims it for that run).
    const tester = runToken('test');
    expect(await next(tester, 'test')).toBe(mid.key);
    expect((await act(mid.key, 'verify', tester)).status).toBe(200);
    expect(status(mid.key)).toBe('done');
    expect(status(top.key)).toBe('done');
  });

  it('review.complete_parent_on: review — the parent goes to review with its subtasks, one test run for all', async () => {
    expect(
      (await call('PATCH', '/projects/sync-music/config', { review: { complete_parent_on: 'review' } })).status,
    ).toBe(200);
    const parent = await add({ title: 'Parent' });
    await add({ title: 'Child', parent_id: parent.key });
    const dev = runToken('dev');
    await act('SM-2', 'start', dev);
    await act('SM-2', 'review', dev);
    expect(status(parent.key)).toBe('review');
    const test = runToken('test');
    expect(await next(test, 'test')).toBe(parent.key);
    expect((await act(parent.key, 'verify', test)).status).toBe(200);
    expect(status(parent.key)).toBe('done');
  });
});
