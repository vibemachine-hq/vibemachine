/**
 * VM-2222 (apix-pause-question-goes-stale): the question "Paused: ... check and resume" is linked to the tasks the pause
 * point waited for, all done by then, and the one of a cycle pause has the same title each time. The inbox sweep takes
 * both for stale and closes them an hour later: the project stays paused and nothing in the inbox says so.
 * Expected: open until the owner answers or resumes (SPEC 6.2, pause points; line 1001: stale = nobody needs it any more).
 */
import type { Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const MIN = 60_000;
let db: MasterDatabase;
let app: FastifyInstance;
let secret: string;
let clock: number;

async function call<T>(method: 'POST' | 'GET', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}
const project = () => db.repos.projects.resolve('shop')!;
const question = () => db.repos.inbox.list({ project_id: project().id, type: 'question' })[0]!;
const finish = async (t: Task) => {
  for (const s of ['start', 'review', 'verify']) await call('POST', `/tasks/${t.key}/${s}`, {});
};

beforeEach(async () => {
  clock = Date.parse('2026-12-07T22:00:00Z');
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  secret = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  await call('POST', '/projects', { name: 'Shop', slug: 'shop' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** Two sweeps, one before and one after the hour the stale mark waits; the project is still paused. */
const expectStillOpen = () => {
  app.inbox!.sweepStale();
  clock += 61 * MIN;
  app.inbox!.sweepStale();
  const { status, thread } = question();
  expect({ project: project().status, status, thread: thread.map((x) => x.text) }).toEqual({
    project: 'paused',
    status: 'open',
    thread: [],
  });
};
const pausePoint = async (point: object) => {
  await call('POST', '/projects/shop/pause-points', point);
};

it('control: the question of the first pause after a cycle stays', async () => {
  await pausePoint({ after_cycle: true });
  await expect.poll(() => project().status).toBe('paused');
  expectStillOpen();
});

it('the question of a pause point after a task stays while the project is paused', async () => {
  const t = await call<Task>('POST', '/projects/shop/tasks', { title: 'Checkout page' });
  await pausePoint({ after_tasks: [t.key] });
  await finish(t);
  await expect.poll(() => project().status).toBe('paused');
  expectStillOpen();
});

it('the question of the second pause after a cycle stays, the first was answered a day ago', async () => {
  await pausePoint({ after_cycle: true });
  await expect.poll(() => project().status).toBe('paused');
  await call('POST', `/inbox/${question().id}/answer`, { option: 'resume' });
  expect(project().status).toBe('active');
  clock += 24 * 60 * MIN;
  await pausePoint({ after_cycle: true });
  await expect.poll(() => project().status).toBe('paused');
  expectStillOpen();
});
