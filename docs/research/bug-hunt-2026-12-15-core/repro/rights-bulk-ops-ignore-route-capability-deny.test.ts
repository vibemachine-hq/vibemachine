/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993 bug hunt (rights): an owner's explicit deny of `tasks.create` (dev run) or `tasks.delete` (project
// controller) closes the single routes but not POST /tasks/bulk: those capabilities are checked only by the routes'
// guard (ROUTE_CAPABILITIES), and TaskService.doBulk's create/delete ops (create(), doDelete()) never ask for them.
// Expected: DECISIONS 2026-12-07 (VM-880) / SPEC §12.1 `tasks.create_bulk`: "each checked by the same `create` path as
// a single create"; SPEC §12 / permissions-enforcement: an explicit deny closes what a role reaches by default.
import type { Project } from '@vibem/shared';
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
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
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

async function call(method: string, url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

describe('a dev run whose role the owner denied tasks.create', () => {
  it('cannot file the task through POST /tasks/bulk either', async () => {
    const denied = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { dev: { tasks: { create: 'deny' } } },
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;

    // The single route follows the deny.
    const single = await call('POST', `/projects/${project.id}/tasks`, token, { title: 'Add a sitemap' });
    expect(single.status).toBe(403);

    const bulk = await call('POST', '/tasks/bulk', token, {
      ops: [{ op: 'create', project_id: project.id, task: { title: 'Add a sitemap' } }],
    });

    // Refused like the single create: the request (403) or the op (ok: false); no task is filed.
    const filed = bulk.status < 400 && bulk.body.results?.[0]?.ok === true;
    expect({ filed, tasks: mdb.repos.tasks.list(project.id).map((t) => t.title) }).toEqual({ filed: false, tasks: [] });
  });
});

describe('a project controller whose role the owner denied tasks.delete', () => {
  it('cannot delete a task through a POST /tasks/bulk delete op either', async () => {
    const denied = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { project_controller: { tasks: { delete: 'deny' } } },
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Checkout page', created_by: 'owner' });

    // The single route follows the deny.
    expect((await call('DELETE', `/tasks/${t.id}`, controller)).status).toBe(403);

    const bulk = await call('POST', '/tasks/bulk', controller, { ops: [{ op: 'delete', id: t.id }] });

    const deleted = bulk.status < 400 && bulk.body.results?.[0]?.ok === true;
    expect({ deleted, task: mdb.repos.tasks.get(t.id)?.title }).toEqual({ deleted: false, task: 'Checkout page' });
  });
});
