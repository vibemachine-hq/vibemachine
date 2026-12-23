// VM-2222: a subtask may depend on its own parent (or on a task that waits for the parent), and a design filed for a task
// may depend on that task. The master accepts both, and then neither side can ever start: a parent waits for its open
// subtasks, an asking task for its design. The cycle check (tasks/service.ts resolveDeps / reaches) follows `depends_on`
// only, resolveParent follows `parent_id` only, and waitForDesign adds its dependency without any check.
// Expected: docs/API.md, tasks: "`depends_on` may reference tasks of any project (no self-dependency, no cycles -> 400)".
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let controller: string;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' } as never) as Project;
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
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

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const add = (body: object) => call<Task>('POST', '/projects/demo/tasks', body);
const next = async () =>
  (await call<{ task: Task | null; reason?: string }>('GET', '/projects/demo/tasks/next?mode=dev', undefined, controller))
    .body;

/** What a caller sees: the request was refused, or it was accepted and the work can go on, or nothing can start. */
async function outcome(status: number) {
  if (status === 400) return 'refused';
  const n = await next();
  return n.task ? 'accepted, a task can start' : `accepted, nothing can ever start: ${n.reason}`;
}
/** Refused, or accepted without the wait that closes the loop: both are fine. */
const FINE = /^refused$|^accepted, a task can start$/;

it('a new subtask that depends on its own parent does not block both for ever', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const child = await add({ title: 'Document the import', parent_id: parent.key, depends_on: [parent.key] });
  expect(await outcome(child.status)).toMatch(FINE);
});

it('a new subtask that depends on a task waiting for the parent does not block them for ever', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const release = (await add({ title: 'Release the import', depends_on: [parent.key] })).body;
  const child = await add({ title: 'Announce it', parent_id: parent.key, depends_on: [release.key] });
  expect(await outcome(child.status)).toMatch(FINE);
});

it('making a task that depends on X a subtask of X does not block both for ever', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const docs = (await add({ title: 'Document the import', depends_on: [parent.key] })).body;
  const moved = await call('PATCH', `/tasks/${docs.key}`, { parent_id: parent.key });
  expect(await outcome(moved.status)).toMatch(FINE);
});

it('a design for a task that depends on this task does not block both for ever', async () => {
  const page = (await add({ title: 'Settings page' })).body;
  const design = await add({ title: 'Draw the settings page', type: 'design', for_task_id: page.key, depends_on: [page.key] });
  expect(await outcome(design.status)).toMatch(FINE);
});

it('control: a plain dependency cycle is refused', async () => {
  const a = (await add({ title: 'A' })).body;
  const b = (await add({ title: 'B', depends_on: [a.key] })).body;
  const back = await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] });
  expect(await outcome(back.status)).toBe('refused');
});
