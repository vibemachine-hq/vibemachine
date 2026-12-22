// VM-2222: a recurring pause point fires again after every master restart. "Its condition held at the last check" lives
// only in the in-memory `holding` set (projects/pause-points.ts), which starts empty: after a restart the first task or
// milestone event pauses the project again, although the owner resumed it and the condition never stopped holding. So does
// a point that was added while its condition already held and that should wait for the next time.
// Expected: pause-points.ts "recurring ones fire again the next time the condition turns true" (SPEC §6.2, VM-95).
import type { PausePoint, Project } from '@vibem/shared';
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

const boot = async () => {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
  });
};

async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}
const status = () => mdb.repos.projects.get(project.id)!.status;

beforeEach(async () => {
  mdb = memoryDb();
  secret = new TokenService({ repos: mdb.repos }).create({ scope: 'owner' }).secret;
  await boot();
  project = await call<Project>('POST', '/projects', { name: 'Shop', slug: 'shop' });
  const m = await call<{ id: string; key: string }>('POST', '/projects/shop/milestones', { title: 'MVP' });
  const t = await call<{ id: string }>('POST', '/projects/shop/tasks', { title: 'last one', milestone_id: m.id });
  // "Pause after this milestone, every time": fires when the milestone's last task is done.
  await call<PausePoint>('POST', '/projects/shop/pause-points', { after_milestone: m.key, recurring: true });
  await call('POST', `/tasks/${t.id}/done`, { note: 'works' });
  expect(status()).toBe('paused');
  await call('POST', '/projects/shop/resume');
  expect(status()).toBe('active');
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

it('control: without a restart later task events do not pause the resumed project again', async () => {
  await call('POST', '/projects/shop/tasks', { title: 'unrelated work' });
  expect(status()).toBe('active');
});

it('after a master restart a task event does not pause the resumed project again', async () => {
  await app.close();
  await boot();
  await call('POST', '/projects/shop/tasks', { title: 'unrelated work' });
  expect(status(), 'the milestone was done before the restart and nothing changed in it').toBe('active');
});

describe('a recurring point added while its condition already holds waits for the next time', () => {
  beforeEach(async () => {
    for (const point of mdb.repos.pausePoints.list(project.id))
      await call('DELETE', `/projects/shop/pause-points/${point.id}`);
    const m = await call<{ id: string; key: string }>('POST', '/projects/shop/milestones', { title: 'Beta' });
    const t = await call<{ id: string }>('POST', '/projects/shop/tasks', { title: 'beta work', milestone_id: m.id });
    await call('POST', `/tasks/${t.id}/done`, { note: 'works' });
    await call<PausePoint>('POST', '/projects/shop/pause-points', { after_milestone: m.key, recurring: true });
    expect(status()).toBe('active');
  });

  it.each([false, true])('it does not fire at the next task event (master restarted between: %s)', async (restart) => {
    if (restart) {
      await app.close();
      await boot();
    }
    await call('POST', '/projects/shop/tasks', { title: 'unrelated work' });
    expect({ status: status(), fired: mdb.repos.pausePoints.list(project.id).map((x) => x.fired_at) }).toEqual({
      status: 'active',
      fired: [null],
    });
  });
});
