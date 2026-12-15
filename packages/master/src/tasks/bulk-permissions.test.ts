// VM-2010 (found by VM-1993, finding R3): an owner's explicit deny of `tasks.create`, `tasks.edit` or `tasks.delete`
// closes the bulk route's ops too, not only the single routes (DECISIONS VM-880: bulk creates are "each checked by the
// same create path as a single create"; SPEC §12: an explicit deny closes what a role reaches by default).
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner = '';
let project: Project;
let n = 0;

beforeAll(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(() => {
  n += 1;
  project = mdb.repos.projects.create({ slug: `shop-${n}`, name: `Shop ${n}` });
});

type Body = { results?: { ok: boolean; error?: { code: string; message: string } }[] };

async function call(method: string, url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Body };
}
/** Sets the project's permission layer (replaces the previous test's). */
async function deny(role: string, capability: 'create' | 'edit' | 'delete') {
  const res = await call('PATCH', `/projects/${project.id}/config?confirm_danger=1`, owner, {
    permissions: { [role]: { tasks: { [capability]: 'deny' } } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const refused = (bulk: { status: number; body: Body }) =>
  bulk.status >= 400 || (bulk.body.results?.[0]?.ok === false && bulk.body.results[0].error?.code === 'forbidden');

describe('bulk task ops follow the single routes’ capabilities (VM-2010)', () => {
  it('a dev run denied tasks.create files nothing through POST /tasks/bulk', async () => {
    await deny('dev', 'create');
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('POST', `/projects/${project.id}/tasks`, token, { title: 'Add a sitemap' })).status).toBe(403);
    const bulk = await call('POST', '/tasks/bulk', token, {
      ops: [{ op: 'create', project_id: project.id, task: { title: 'Add a sitemap' } }],
    });
    expect(refused(bulk)).toBe(true);
    expect(mdb.repos.tasks.list(project.id)).toEqual([]);
  });

  it('a project controller denied tasks.delete deletes nothing in bulk; one denied tasks.edit edits nothing', async () => {
    await deny('project_controller', 'delete');
    const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Checkout page', created_by: 'owner' });
    expect((await call('DELETE', `/tasks/${t.id}`, controller)).status).toBe(403);
    expect(refused(await call('POST', '/tasks/bulk', controller, { ops: [{ op: 'delete', id: t.id }] }))).toBe(true);
    expect(mdb.repos.tasks.get(t.id)?.title).toBe('Checkout page');
    // Edits and creates stay open under this layer.
    const edit = await call('POST', '/tasks/bulk', controller, {
      ops: [{ op: 'update', id: t.id, patch: { title: 'Checkout page v2' } }],
    });
    expect(edit.body.results?.[0]?.ok).toBe(true);

    await deny('project_controller', 'edit');
    expect((await call('PATCH', `/tasks/${t.id}`, controller, { title: 'Checkout page v3' })).status).toBe(403);
    const denied = await call('POST', '/tasks/bulk', controller, {
      ops: [{ op: 'update', id: t.id, patch: { title: 'Checkout page v3' } }],
    });
    expect(refused(denied)).toBe(true);
    expect(mdb.repos.tasks.get(t.id)?.title).toBe('Checkout page v2');
    const create = await call('POST', '/tasks/bulk', controller, {
      ops: [{ op: 'create', project_id: project.id, task: { title: 'Filed in bulk' } }],
    });
    expect(create.body.results?.[0]?.ok).toBe(true);
  });
});
