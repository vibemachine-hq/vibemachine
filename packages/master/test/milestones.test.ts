// Milestones (task 21, SPEC §4.4): CRUD, ordering, acceptance check by test runs, status derived from tasks.
import type { MilestoneView, Project, Task } from '@vibem/shared';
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

function runToken(mode: 'dev' | 'test'): string {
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
async function call<T = MilestoneView>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, headers: res.headers };
}
const M = '/projects/sync-music/milestones';
const task = async (body: object) => (await call<Task>('POST', '/projects/sync-music/tasks', body)).body;
const activity = (type: string) => mdb.repos.events.list({ types: [type], limit: 50 }).map((e) => e.data);

describe('CRUD and ordering', () => {
  it('derives keys, orders by order then key, addresses by key or id, keeps tasks on delete', async () => {
    const m0 = await call('POST', M, { title: 'Foundations', acceptance: ['builds'] });
    expect(m0.status).toBe(201);
    expect(m0.body).toMatchObject({ key: 'M0', order: 0, status: 'open', checked: null, progress: { total: 0 } });
    const m1 = (await call('POST', M, { title: 'Core' })).body;
    const m5 = (await call('POST', M, { title: 'Later', key: 'M5', order: -1 })).body;
    expect((await call('POST', M, { title: 'dup', key: 'M5' })).status).toBe(409);
    const list = await call<{ items: MilestoneView[] }>('GET', M);
    expect(list.body.items.map((m) => m.key)).toEqual(['M5', 'M0', 'M1']);
    expect((await call('GET', `${M}/m1`)).body.id).toBe(m1.id);
    expect((await call('GET', `${M}/${m5.id}`)).body.key).toBe('M5');
    expect((await call('GET', `${M}/M9`)).status).toBe(404);
    const patched = await call('PATCH', `${M}/M1`, { title: 'Core domain', order: 7 }, owner, {
      'if-match': `"${m1.version}"`,
    });
    expect(patched.body).toMatchObject({ title: 'Core domain', order: 7, version: m1.version + 1 });
    expect((await call('PATCH', `${M}/M1`, { title: 'x' }, owner, { 'if-match': '"1"' })).status).toBe(409);
    const t = await task({ title: 'in M1', milestone_id: m1.id });
    expect((await call('DELETE', `${M}/M1`)).status).toBe(200);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.milestone_id).toBeNull();
    expect(activity('milestone.created')).toHaveLength(3);
  });

  it('status cannot be set by hand (it is derived)', async () => {
    await call('POST', M, { title: 'x' });
    const res = await call('PATCH', `${M}/M0`, { status: 'done' });
    expect(res.body.status).toBe('open');
  });
});

describe('derived status', () => {
  it('done when all non-cancelled tasks are done and the acceptance is checked; reopens on new work', async () => {
    const m = (await call('POST', M, { title: 'Core', acceptance: ['tasks API works'] })).body;
    const a = await task({ title: 'a', milestone_id: m.id });
    const b = await task({ title: 'b', milestone_id: m.id });
    const c = await task({ title: 'c', milestone_id: m.id });
    await call('POST', `/tasks/${c.key}/cancel`);
    await call('POST', `/tasks/${a.key}/done`);
    let view = (await call('GET', `${M}/M0`)).body;
    expect(view.progress).toEqual({ total: 3, done: 1, cancelled: 1, open: 1 });

    // A test run checks the acceptance before the last task is done: still open.
    const tester = runToken('test');
    const checked = await call('POST', `${M}/M0/check`, { passed: true, note: 'all criteria met' }, tester);
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({ status: 'open', checked: { note: 'all criteria met' } });
    expect(checked.body.checked?.by).toMatch(/^run:/);

    await call('POST', `/tasks/${b.key}/done`);
    view = (await call('GET', `${M}/M0`)).body;
    expect(view.status).toBe('done');
    expect(activity('milestone.done')).toHaveLength(1);

    // New work in the milestone reopens it.
    await task({ title: 'd', milestone_id: m.id });
    expect((await call('GET', `${M}/M0`)).body.status).toBe('open');
    expect(activity('milestone.reopened')).toHaveLength(1);
  });

  it('a failed check, changed acceptance or a task moving out also decide the status', async () => {
    const m = (await call('POST', M, { title: 'Core', acceptance: ['one'] })).body;
    const t = await task({ title: 'a', milestone_id: m.id });
    await call('POST', `/tasks/${t.key}/done`);
    await call('POST', `${M}/M0/check`, { passed: true });
    expect((await call('GET', `${M}/M0`)).body.status).toBe('done');
    const failed = await call('POST', `${M}/M0/check`, { passed: false, note: 'criterion one fails' });
    expect(failed.body).toMatchObject({
      status: 'open',
      checked: null,
      failed_check: { by: 'owner', note: 'criterion one fails' },
    });
    // Title edits keep the failure; a pass or other criteria clear it (VM-2602).
    expect((await call('PATCH', `${M}/M0`, { title: 'Core 2' })).body.failed_check?.note).toBe('criterion one fails');
    expect((await call('POST', `${M}/M0/check`, { passed: true })).body).toMatchObject({ failed_check: null });
    const byRun = await call('POST', `${M}/M0/check`, { passed: false }, runToken('test'));
    expect(byRun.body.failed_check).toMatchObject({ by: expect.stringMatching(/^run:/), note: null });
    expect((await call('PATCH', `${M}/M0`, { acceptance: ['one', 'more'] })).body.failed_check).toBeNull();
    await call('POST', `${M}/M0/check`, { passed: true });
    expect((await call('PATCH', `${M}/M0`, { acceptance: ['one', 'two'] })).body).toMatchObject({
      status: 'open',
      checked: null,
    });
    await call('POST', `${M}/M0/check`, { passed: true });
    const open = await task({ title: 'b', milestone_id: m.id });
    expect((await call('GET', `${M}/M0`)).body.status).toBe('open');
    await call('PATCH', `/tasks/${open.key}`, { milestone_id: null });
    expect((await call('GET', `${M}/M0`)).body.status).toBe('done');
    await call('DELETE', `/tasks/${t.key}`);
    expect((await call('GET', `${M}/M0`)).body).toMatchObject({ status: 'done', progress: { total: 0 } });
  });

  it('only test runs (and owner/controllers) record checks; runs read milestones', async () => {
    await call('POST', M, { title: 'x' });
    const dev = runToken('dev');
    expect((await call('POST', `${M}/M0/check`, { passed: true }, dev)).status).toBe(403);
    expect((await call('GET', M, undefined, dev)).status).toBe(200);
    expect((await call('POST', M, { title: 'y' }, dev)).status).toBe(403);
  });
});
