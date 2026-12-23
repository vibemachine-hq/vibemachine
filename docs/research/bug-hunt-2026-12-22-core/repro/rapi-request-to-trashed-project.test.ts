// VM-2222: a project in the trash takes no writes ("hidden, frozen, no runs", SPEC; POST /projects/:id/tasks answers 409
// `project_deleted`), but a cross-project request (POST /projects/:id/requests {to_project}) and the create of
// POST /tasks/bulk still put tasks into it. The request also parks the asking task in `waiting` for a task nobody can
// do, and the purge of the target does not release it. Expected: 409 `project_deleted` like the single create.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;

describe('tasks for a project in the trash', () => {
  let mdb: MasterDatabase;
  let app: App;
  let owner: string;
  let gctl: string;
  let run: string;
  let shop: Project;
  let blog: Project;
  let task: { id: string; key: string };

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    blog = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    owner = tokens.create({ scope: 'owner' }).secret;
    gctl = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    task = (await call('POST', '/projects/shop/tasks', owner, { title: 'Needs a feed from the blog' })).body as never;
    const r = mdb.repos.runs.create({
      project_id: shop.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_id: task.id,
    } as never);
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    run = tokens.create({ scope: `run:${r.id}` }).secret;
    const gone = await call('DELETE', '/projects/blog', owner, { confirm: 'blog' });
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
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

  it('control: a task created in the trashed project is refused', async () => {
    const r = await call('POST', '/projects/blog/tasks', owner, { title: 'x' });
    expect([r.status, r.body.error?.details?.reason]).toEqual([409, 'project_deleted']);
  });

  it('a cross-project request to a project in the trash is refused and the asking task goes on', async () => {
    const r = await call('POST', '/projects/shop/requests', run, {
      to_project: 'blog',
      title: 'A feed',
      ref_task: task.key,
    });
    expect({
      status: r.status,
      asking: mdb.repos.tasks.get(task.id)?.status,
      inTrash: mdb.repos.tasks.list(blog.id).map((t) => t.key),
    }).toEqual({ status: 409, asking: 'in_progress', inTrash: [] });
  });

  it('a bulk create in a project in the trash fails like the single create', async () => {
    const r = await call('POST', '/tasks/bulk', gctl, {
      ops: [{ op: 'create', project_id: blog.id, task: { title: 'x' } }],
    });
    expect(r.body.results?.[0]?.ok, JSON.stringify(r.body)).toBe(false);
  });
});
