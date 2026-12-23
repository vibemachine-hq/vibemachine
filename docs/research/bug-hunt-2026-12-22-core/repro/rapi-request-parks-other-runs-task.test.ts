// VM-2222: only the run that holds a task parks it: block, wait-owner and a blocking question answer another run with
// 409 `taken_by_run` (VM-2009, VM-2047, TaskService.checkClaim). POST /projects/:id/requests {ref_task} parks a task
// too (`waiting`), without that check: any run of the project takes the task out of the hands of the run working on it,
// whose review is then refused. Expected: 409 `taken_by_run`, the task stays in progress and no request is created.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;

describe('a cross-project request for a task another run holds', () => {
  let mdb: MasterDatabase;
  let app: App;
  let blog: Project;
  let holder: string;
  let other: string;
  let task: { id: string; key: string };

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    blog = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    const owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    const devRun = (task_ids: string[]) => {
      const r = mdb.repos.runs.create({
        project_id: shop.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      } as never);
      mdb.repos.runs.update(r.id, { task_ids } as never);
      return tokens.create({ scope: `run:${r.id}` }).secret;
    };
    task = (await call('POST', '/projects/shop/tasks', owner, { title: 'The checkout' })).body as never;
    holder = devRun([task.id]);
    other = devRun([]);
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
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
  const request = (bearer: string) =>
    call('POST', '/projects/shop/requests', bearer, { to_project: 'blog', title: 'A feed', ref_task: task.key });
  const status = () => mdb.repos.tasks.get(task.id)?.status;

  it('control: the run that holds the task lets it wait', async () => {
    expect((await request(holder)).status).toBe(201);
    expect(status()).toBe('waiting');
  });

  it('control: another run cannot block it', async () => {
    const r = await call('POST', `/tasks/${task.id}/block`, other, { note: 'needs a feed' });
    expect([r.status, r.body.error?.code, status()]).toEqual([409, 'taken_by_run', 'in_progress']);
  });

  it('another run cannot let it wait either, and the holder can hand it in', async () => {
    const r = await request(other);
    const requests = mdb.repos.tasks.list(blog.id).length;
    const review = await call('POST', `/tasks/${task.id}/review`, holder, { note: 'done' });
    expect({ request: r.status, code: r.body.error?.code, requests, review: review.status }).toEqual({
      request: 409,
      code: 'taken_by_run',
      requests: 0,
      review: 200,
    });
  });
});
