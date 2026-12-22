// VM-2222: a recurring pause point with focus ("Every time it happens" plus "Focus: until then runs get only this
// milestone's tasks") keeps the focus after it fired: a recurring point is always `pending` (projects/pause-points.ts), and
// `pauseFocus` restricts runs while a point is pending. Once the owner resumes the project, only the finished tasks are on
// offer: ready work elsewhere starts no run, the scheduler says "no work in any mode".
// Expected: the option's own text in the dialog and in `vibem pause-point add --focus`: "until then".
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { pauseFocus } from '../../../../packages/master/src/projects/pause-points.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let secret: string;
let project: Project;
let milestone: { id: string; key: string };
let inside: Task;

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}
const nextMode = () => call<{ mode: string | null; reason: string }>('GET', '/projects/shop/next-mode');
const status = () => mdb.repos.projects.get(project.id)!.status;

beforeEach(async () => {
  mdb = memoryDb();
  secret = new TokenService({ repos: mdb.repos }).create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
  });
  project = await call<Project>('POST', '/projects', { name: 'Shop', slug: 'shop' });
  milestone = await call('POST', '/projects/shop/milestones', { title: 'MVP' });
  inside = await call<Task>('POST', '/projects/shop/tasks', { title: 'last of the MVP', milestone_id: milestone.id });
  await call<Task>('POST', '/projects/shop/tasks', { title: 'ready work outside the milestone' });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

describe.each([false, true])('a focused pause point after a milestone (every time: %s)', (recurring) => {
  it('lets the project take other ready work once it fired and the owner resumed', async () => {
    await call('POST', '/projects/shop/pause-points', { after_milestone: milestone.key, focus: true, recurring });
    await call('POST', `/tasks/${inside.id}/done`, { note: 'works' });
    expect(status()).toBe('paused');
    await call('POST', '/projects/shop/resume');
    expect(status()).toBe('active');
    expect(await nextMode()).toMatchObject({ mode: 'dev' });
  });
});

it('control: a recurring focus holds other work back until the milestone is done', async () => {
  await call('POST', '/projects/shop/pause-points', { after_milestone: milestone.key, focus: true, recurring: true });
  expect([...pauseFocus(mdb.repos, project.id, 'dev')!]).toEqual([inside.id]);
});
