// VM-1223 repro (data): history retention (`gc`, history.retention_days.task = 90) deletes *every* record of a task
// untouched for 90 days, including the snapshot of its current version. The first write after that can no longer be
// reverted: revert-own says "your last write created the task", undo-by-actor skips it ("no earlier version").
import type { HistoryUndoResult, Project, Task } from '../../../../packages/shared/src/index.js';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { gcRunner } from '../../../../packages/master/src/jobs/gc.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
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

async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

const DAY = 86_400_000;
const runGc = () =>
  gcRunner(mdb.repos, () => Date.now() + 100 * DAY)({
    progress: () => {},
    log: () => {},
    signal: new AbortController().signal,
  } as never);

it('a task untouched for > 90 days keeps its current version in history, so the next write can be reverted', async () => {
  const t = (await call<Task>('POST', '/projects/demo/tasks', { title: 'original title', priority: 2 })).body;
  // 100 days pass without a change; the daily gc runs with the default retention (tasks: 90 days).
  await runGc();
  // The controller edits the task, then wants to undo its own write.
  expect((await call('PATCH', `/tasks/${t.key}`, { title: 'wrong edit' }, ctl)).status).toBe(200);
  const undone = await call<{ message?: string }>('POST', `/tasks/${t.key}/revert`, undefined, ctl);
  expect(JSON.stringify(undone.body)).not.toMatch(/created/);
  expect(undone.status).toBe(200);
  expect((await call<Task>('GET', `/tasks/${t.key}`)).body.title).toBe('original title');
});

it('undo by actor of a write to an old task restores it instead of skipping "no earlier version recorded"', async () => {
  const t = (await call<Task>('POST', '/projects/demo/tasks', { title: 'original title', priority: 2 })).body;
  await runGc();
  // (memoryDb runs a fake clock: everything the controller wrote is after this)
  const since = '2000-01-01T00:00:00.000Z';
  await call('PATCH', `/tasks/${t.key}`, { title: 'wrong edit' }, ctl);
  const res = await call<HistoryUndoResult>('POST', '/history/undo', {
    actor: `controller:${project.id}`,
    since,
    dry_run: true,
  });
  expect(res.body.items).toEqual([expect.objectContaining({ entity: 'task', action: 'revert' })]);
});
