// VM-2222: a history revert (or undo) of a task writes the old `depends_on` and `parent_id` back without the checks of
// a task PATCH: when the other task has come to depend on this one since, the two depend on each other, so each waits
// for the other. The same edit by PATCH is refused.
// Expected (SPEC §17.18 "a new version, never destructive"; tasks/service.ts resolveDeps → 400 'dependencies would form
// a cycle'): the revert is refused or drops the link, never a cycle.
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const task = async (title: string, extra: object = {}) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, ...extra })).body;
const row = (id: string) => db.repos.tasks.get(id)!;

describe('VM-2222 task reverts and links', () => {
  it('a revert does not make two tasks depend on each other', async () => {
    const a = await task('Schema');
    const b = await task('Screen', { depends_on: [a.key] }); // version 1: Screen waits for Schema
    expect((await call('PATCH', `/tasks/${b.key}`, { depends_on: [] })).status).toBe(200); // version 2
    expect((await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] })).status).toBe(200); // the order was turned
    // Control: the same edit by PATCH is refused.
    const patched = await call<{ error: { message: string } }>('PATCH', `/tasks/${b.key}`, { depends_on: [a.key] });
    expect(patched.status).toBe(400);
    expect(patched.body.error.message).toMatch(/cycle/);

    await call('POST', '/history/revert', { entity: 'task', id: b.id, version: 1 });
    const cycle = row(a.id).depends_on.includes(b.id) && row(b.id).depends_on.includes(a.id);
    expect(cycle, `${a.key} → ${row(a.id).depends_on.length} dep, ${b.key} → ${row(b.id).depends_on.length} dep`).toBe(false);
  });

  it('a revert does not make two tasks parents of each other', async () => {
    const a = await task('Epic');
    const b = await task('Part', { parent_id: a.key });
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: null })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${a.key}`, { parent_id: b.key })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: a.key })).status).toBe(400); // control
    await call('POST', '/history/revert', { entity: 'task', id: b.id, version: 1 });
    expect(row(a.id).parent_id === b.id && row(b.id).parent_id === a.id).toBe(false);
  });
});
