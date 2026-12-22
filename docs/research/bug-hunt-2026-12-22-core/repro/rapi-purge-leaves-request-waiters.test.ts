// VM-2222: a task that waits on a cross-project request goes back to `ready` with a note when the request is done,
// cancelled or deleted (docs/API.md, POST /projects/:id/requests). When the target project is moved to the trash and
// purged, its request is deleted by the database cascade and nothing releases the asking task: it stays `waiting` on a
// task that no longer exists. Expected after the purge: `ready`, with the note, like after DELETE of the request.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;

describe('a cross-project request whose target project is purged', () => {
  let mdb: MasterDatabase;
  let app: App;
  let owner: string;
  let ctl: string;
  let blog: Project;
  let task: { id: string; key: string };
  let requestId: string;

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    blog = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    task = (await call('POST', '/projects/shop/tasks', owner, { title: 'Needs a feed' })).body as never;
    const r = await call('POST', '/projects/shop/requests', ctl, {
      to_project: 'blog',
      title: 'A feed',
      ref_task: task.key,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    requestId = r.body.request.id;
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('waiting');
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  async function call(method: string, url: string, bearer: string, payload?: object) {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json<Record<string, any>>() }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  it('control: deleting the request releases the asking task', async () => {
    expect((await call('DELETE', `/tasks/${requestId}`, owner)).status).toBeLessThan(300);
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', waiting_on: null });
  });

  it('purging the target project releases the asking task', async () => {
    expect((await call('DELETE', '/projects/blog', owner, { confirm: 'blog' })).status).toBe(200);
    expect((await call('POST', '/projects/blog/purge', owner)).status).toBe(202);
    for (let i = 0; i < 1000 && mdb.repos.projects.get(blog.id); i++) await new Promise((r) => setImmediate(r));
    expect(mdb.repos.tasks.get(requestId)).toBeUndefined();
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', waiting_on: null });
  });
});
