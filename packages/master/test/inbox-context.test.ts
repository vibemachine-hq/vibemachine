/**
 * Task VM-929: inbox items read through the API carry their project and linked tasks (the inbox groups by them);
 * global items have no project, tasks that are gone are left out, `?fields=` can pick the context, and the stored
 * item is not changed.
 */
import type { InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = InboxItem>(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as T;
}

it('lists and loads items with their project and tasks', async () => {
  const p = await call<Project>('POST', '/projects', { name: 'Shop' });
  const a = await call<Task>('POST', `/projects/${p.slug}/tasks`, { title: 'Checkout: Stripe webhooks' });
  const b = await call<Task>('POST', `/projects/${p.slug}/tasks`, { title: 'Release 2.4' });
  const tied = await call('POST', '/inbox', {
    project_id: p.id,
    type: 'question',
    title: 'Which signing secret?',
    task_ids: [b.key, a.key],
  });
  const loose = await call('POST', '/inbox', { project_id: p.id, type: 'proposal', title: 'Split the checkout' });
  const global = await call('POST', '/inbox', { type: 'question', title: 'Which node gets the disk?' });

  const items = (await call<{ items: InboxItem[] }>('GET', '/inbox?status=open')).items;
  const byId = new Map(items.map((i) => [i.id, i]));
  const ref = { id: p.id, slug: p.slug, name: 'Shop' };
  expect(byId.get(tied.id)).toMatchObject({
    project: ref,
    tasks: [
      { id: b.id, key: b.key, title: 'Release 2.4', status: b.status },
      { id: a.id, key: a.key, title: 'Checkout: Stripe webhooks', status: a.status },
    ],
  });
  expect(byId.get(loose.id)).toMatchObject({ project: ref, tasks: [] });
  expect(byId.get(global.id)).toMatchObject({ project: null, tasks: [] });
  expect(await call('GET', `/inbox/${tied.id}`)).toMatchObject({
    project: ref,
    tasks: [{ key: b.key }, { key: a.key }],
  });

  // `?fields=` picks the context like any field.
  const picked = (
    await call<{ items: object[] }>('GET', `/inbox?status=open&project=${p.slug}&type=question&fields=id,tasks`)
  ).items;
  expect(picked).toEqual([{ id: tied.id, tasks: expect.any(Array) }]);

  // The stored item keeps only its ids.
  expect(mdb.repos.inbox.get(tied.id)).not.toHaveProperty('tasks');
  expect(mdb.repos.inbox.get(tied.id)).not.toHaveProperty('project');
});
