// Task VM-1021: the platform catches duplicate tasks on create (API, CLI, MCP, bulk) — no agent, no LLM involved.
import type { Project, Task, TaskBulkResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  // The same-run window compares stored times with the real clock.
  mdb = memoryDb(Date.now());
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

interface ErrorBody {
  error: { code: string; message: string; details?: { duplicate_of?: string; candidates?: { key: string }[] } };
}

async function post<T>(url: string, payload: object, bearer = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as T };
}
const create = (payload: object, bearer = owner) =>
  post<Task & ErrorBody>('/projects/sync-music/tasks', payload, bearer);
const add = async (payload: object, bearer = owner) => {
  const r = await create(payload, bearer);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Task;
};
function runToken() {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
const configure = (duplicates: object) =>
  mdb.repos.projects.update(project.id, { config_overrides: { duplicates } } as never);

describe('runs: duplicates are refused with the existing key', () => {
  it('an exact (normalised) title of an open task → 409 duplicate_task naming it', async () => {
    const t = await add({ title: 'Fix the login bug' });
    const r = await create({ title: 'fix: the LOGIN bug!' }, runToken());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('duplicate_task');
    expect(r.body.error.message).toContain(`duplicate of ${t.key}`);
    expect(r.body.error.details?.duplicate_of).toBe(t.key);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(1);
  });

  it('a near-identical title (above the threshold) is refused; allow_duplicate does not help a run', async () => {
    const t = await add({ title: 'Inbox swipe left opens the reason sheet' });
    const r = await create({ title: 'Inbox swipe-left opens a reason sheet', allow_duplicate: true }, runToken());
    expect(r.status).toBe(409);
    expect(r.body.error.details?.duplicate_of).toBe(t.key);
  });

  it('different work and closed tasks are no duplicates', async () => {
    const done = await add({ title: 'Fix the login bug' });
    mdb.repos.tasks.update(done.id, { status: 'done' } as never);
    const dev = runToken();
    await add({ title: 'Fix the login bug' }, dev);
    await add({ title: 'Add a dark mode to settings' }, dev);
  });

  it('the threshold is configurable: null = exact titles only, enabled false = no check', async () => {
    await add({ title: 'Inbox swipe left opens the reason sheet' });
    configure({ threshold: null });
    await add({ title: 'Inbox swipe-left opens a reason sheet' }, runToken());
    expect((await create({ title: 'inbox swipe left opens the reason sheet' }, runToken())).status).toBe(409);
    configure({ enabled: false });
    await add({ title: 'Inbox swipe left opens the reason sheet' }, runToken());
  });
});

describe('same-run repeated creates are idempotent', () => {
  it('the same run creating the same title again within the window gets its first task back', async () => {
    const dev = runToken();
    const first = await add({ title: 'Flaky e2e: inbox swipe' }, dev);
    const again = await add({ title: 'Flaky e2e: inbox swipe', description: 'retry' }, dev);
    expect(again.id).toBe(first.id);
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(1);
    // Another run gets the refusal instead.
    const r = await create({ title: 'Flaky e2e: inbox swipe' }, runToken());
    expect(r.body.error.details?.duplicate_of).toBe(first.key);
  });
});

describe('owner and controllers: a warning with candidates, allow_duplicate proceeds', () => {
  it('owner gets possible_duplicate with the candidates and creates it with allow_duplicate', async () => {
    const a = await add({ title: 'Fix the login bug' });
    const r = await create({ title: 'Fix the login bug' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('possible_duplicate');
    expect(r.body.error.details?.candidates?.map((c) => c.key)).toEqual([a.key]);
    const b = await add({ title: 'Fix the login bug', allow_duplicate: true });
    expect(b.id).not.toBe(a.id);
  });

  it('a controller is warned the same way', async () => {
    await add({ title: 'Fix the login bug' });
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const r = await create({ title: 'Fix the login bugs' }, ctl);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('possible_duplicate');
    await add({ title: 'Fix the login bugs', allow_duplicate: true }, ctl);
  });

  it('bulk creates are checked against open tasks and against each other', async () => {
    await add({ title: 'Existing task' });
    const op = (title: string, extra: object = {}) => ({
      op: 'create',
      project_id: project.id,
      task: { title, ...extra },
    });
    const r = await post<TaskBulkResult>('/tasks/bulk', {
      ops: [
        op('Existing task'),
        op('Brand new task'),
        op('Brand new task'),
        op('Brand new task', { allow_duplicate: true }),
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.results.map((x) => x.ok)).toEqual([false, true, false, true]);
    expect(r.body.results[0]?.error?.code).toBe('possible_duplicate');
    expect(r.body.results[2]?.error?.code).toBe('possible_duplicate');
  });
});

describe('red tests filed twice: similar_tasks (VM-1898)', () => {
  const red = {
    title: 'Gate red on develop',
    description: 'e2e/screens-inbox.spec.ts fails at the swipe step',
    type: 'bug',
  };

  it('a run filing a bug naming the same test as a task in review gets 409 similar_tasks; not_duplicate files it', async () => {
    const fix = await add({
      title: 'Fix the inbox swipe test',
      description: 'screens-inbox.spec.ts times out',
      type: 'bug',
    });
    mdb.repos.tasks.update(fix.id, { status: 'review' } as never);
    const dev = runToken();
    const r = await create(red, dev);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('similar_tasks');
    expect(r.body.error.message).toContain(`${fix.key} (review; same test file screens-inbox.spec.ts)`);
    expect(r.body.error.message).toContain(`vibem task note ${fix.key}`);
    expect(r.body.error.details?.candidates?.map((c) => c.key)).toEqual([fix.key]);
    await add({ ...red, not_duplicate: true }, dev);
  });

  it('a done task counts for 72 h; a feature task, the owner and an unrelated test pass', async () => {
    const fix = await add({ title: 'Fix the inbox swipe test', description: 'screens-inbox.spec.ts', type: 'bug' });
    mdb.repos.tasks.update(fix.id, {
      status: 'done',
      done_at: new Date(Date.now() - 10 * 3600_000).toISOString(),
    } as never);
    expect((await create(red, runToken())).body.error.code).toBe('similar_tasks');
    // A controller is asked as well.
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await create(red, ctl)).body.error.code).toBe('similar_tasks');
    const feature = await add({ ...red, type: 'feature' }, runToken());
    const byOwner = await add({ ...red, title: 'Inbox swipe red' });
    for (const t of [feature, byOwner]) mdb.repos.tasks.update(t.id, { status: 'cancelled' } as never);
    mdb.repos.tasks.update(fix.id, { done_at: new Date(Date.now() - 80 * 3600_000).toISOString() } as never);
    await add(red, runToken());
  });
});

it('a confirmed create without an open lane does not read every task of the project (VM-2940)', async () => {
  await add({ title: 'Fix the login bug' });
  const list = vi.spyOn(mdb.repos.tasks, 'list');
  await add({ title: 'Fix the login bug', allow_duplicate: true });
  expect(list).not.toHaveBeenCalled();
  // The spy sees the reads the gate still needs.
  expect((await create({ title: 'Fix the login bug' })).status).toBe(409);
  expect(list).toHaveBeenCalled();
});
