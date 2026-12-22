// VM-2222: deleting a milestone leaves the pause point that waits for it. The point can never fire
// (projects/pause-points.ts `satisfied`: `if (!m) return false`), and with `focus` it stays pending for ever while its set of
// tasks is empty: no run starts for any ready task of the project, and the scheduler says "no work in any mode".
// Expected: SPEC §6.2 "With `focus` the scheduler gives out only the trigger's tasks while the point is pending": a trigger that is
// gone cannot hold the project (a point after tasks already treats deleted tasks as reached).
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let secret: string;
let project: Project;

async function call<T>(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return (res.body ? res.json() : undefined) as T;
}
const nextMode = () => call<{ mode: string | null; reason: string }>('GET', '/projects/shop/next-mode');
const pendingPoints = () => mdb.repos.pausePoints.list(project.id).filter((p) => p.fired_at === null);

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
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

describe('a focused pause point whose trigger is deleted', () => {
  it('does not hold the project once its milestone is deleted', async () => {
    const m = await call<{ id: string; key: string }>('POST', '/projects/shop/milestones', { title: 'MVP' });
    await call<Task>('POST', '/projects/shop/tasks', { title: 'part of the MVP', milestone_id: m.id });
    await call<Task>('POST', '/projects/shop/tasks', { title: 'other ready work' });
    await call('POST', '/projects/shop/pause-points', { after_milestone: m.key, focus: true });
    expect(await nextMode()).toMatchObject({ mode: 'dev' });

    // The owner drops the milestone; its tasks stay (without a milestone), both ready.
    await call('DELETE', `/projects/shop/milestones/${m.key}`);
    expect(mdb.repos.tasks.list(project.id).map((t) => [t.status, t.milestone_id])).toEqual([
      ['ready', null],
      ['ready', null],
    ]);
    expect(mdb.repos.projects.get(project.id)!.status).toBe('active');
    // A dev run has two ready tasks to take.
    expect(await nextMode(), `pending points: ${JSON.stringify(pendingPoints())}`).toMatchObject({ mode: 'dev' });
  });

  it('control: without focus (or without a pause point) deleting the milestone changes nothing for the scheduler', async () => {
    const m = await call<{ id: string; key: string }>('POST', '/projects/shop/milestones', { title: 'MVP' });
    await call<Task>('POST', '/projects/shop/tasks', { title: 'part of the MVP', milestone_id: m.id });
    await call('POST', '/projects/shop/pause-points', { after_milestone: m.key });
    await call('DELETE', `/projects/shop/milestones/${m.key}`);
    expect(await nextMode()).toMatchObject({ mode: 'dev' });
  });
});
