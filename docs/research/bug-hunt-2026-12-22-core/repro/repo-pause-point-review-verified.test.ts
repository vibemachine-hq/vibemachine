/**
 * VM-2222 (repo-pause-point-review-verified): a pause point "after A and B reach review" counts only the statuses
 * `review` and `done`. A task that a test run has verified and that waits for the owner's approval is `verified`: past
 * review, but not counted. When the last task reaches review meanwhile, the project does not pause and goes on.
 * Expected: SPEC 6.2 "Pause points": the point fires "after given tasks reach review or done".
 */
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  project = await call<Project>('/projects', { name: 'Shop', slug: 'shop' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T>(url: string, payload: object) {
  const headers = { authorization: `Bearer ${owner}` };
  const res = await app.inject({ method: 'POST', url: `/api/v1${url}`, headers, payload });
  if (res.statusCode >= 300) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
  return res.json() as T;
}
const act = (t: Task, action: string) => call<Task>(`/tasks/${t.key}/${action}`, {});
const status = () => db.repos.projects.get(project.id)!.status;

/** A (with the owner's review) and B, a pause point after both reached review. */
async function setup() {
  const a = await call<Task>('/projects/shop/tasks', { title: 'A', owner_review: true });
  const b = await call<Task>('/projects/shop/tasks', { title: 'B' });
  await call('/projects/shop/pause-points', { after_tasks: [a.key, b.key], on: 'review' });
  await act(a, 'start');
  await act(a, 'review');
  await act(b, 'start');
  expect(status()).toBe('active');
  return { a, b };
}

describe('VM-2222 pause point after tasks reach review', () => {
  it('pauses when the last task reaches review while another one waits for the approval', async () => {
    const { a, b } = await setup();
    await act(a, 'verify');
    expect(db.repos.tasks.get(a.id)!.status).toBe('verified');
    await act(b, 'review');
    expect(status()).toBe('paused');
  });

  it('control: pauses when both are in review', async () => {
    const { b } = await setup();
    await act(b, 'review');
    expect(status()).toBe('paused');
  });
});
