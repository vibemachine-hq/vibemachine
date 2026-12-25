// VM-2305 (found by VM-2222): a parent waits for its open subtasks and an asking task for its design, so these waits count
// in the dependency cycle check (docs/API.md, tasks: no cycles -> 400), else neither side could ever start.
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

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
  (
    await call<{ task: Task | null; reason?: string }>(
      'GET',
      '/projects/demo/tasks/next?mode=dev',
      undefined,
      controller,
    )
  ).body;

/** What a caller sees: the request was refused, or it was accepted and the work can go on, or nothing can start. */
async function outcome(status: number) {
  if (status === 400) return 'refused';
  const n = await next();
  return n.task ? 'accepted, a task can start' : `accepted, nothing can ever start: ${n.reason}`;
}
const FINE = /^refused$/;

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
  const design = await add({
    title: 'Draw the settings page',
    type: 'design',
    for_task_id: page.key,
    depends_on: [page.key],
  });
  expect(await outcome(design.status)).toMatch(FINE);
});

it('control: a plain dependency cycle is refused', async () => {
  const a = (await add({ title: 'A' })).body;
  const b = (await add({ title: 'B', depends_on: [a.key] })).body;
  const back = await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] });
  expect(await outcome(back.status)).toBe('refused');
});

it('a dependency on a task whose open subtask waits for this one is refused, a closed subtask holds nothing', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const base = (await add({ title: 'Schema' })).body;
  const child = (await add({ title: 'Parser', parent_id: parent.key, depends_on: [base.key] })).body;
  const back = await call<{ error: { message: string } }>('PATCH', `/tasks/${base.key}`, { depends_on: [parent.key] });
  expect(back.status).toBe(400);
  expect(back.body.error.message).toContain('cycle');
  mdb.repos.tasks.update(child.id, { status: 'done' });
  expect((await call('PATCH', `/tasks/${base.key}`, { depends_on: [parent.key] })).status).toBe(200);
});

it('a subtask leaves its parent and waits for it in one edit; the refusal names who waits', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const child = (await add({ title: 'Docs', parent_id: parent.key })).body;
  const both = await call<{ error: { message: string } }>('PATCH', `/tasks/${child.key}`, { depends_on: [parent.key] });
  expect(both.status).toBe(400);
  const out = await call('PATCH', `/tasks/${child.key}`, { parent_id: null, depends_on: [parent.key] });
  expect(out.status).toBe(200);
  const again = await call<{ error: { message: string } }>('PATCH', `/tasks/${child.key}`, { parent_id: parent.key });
  expect(again.body.error.message).toContain(`${parent.key} waits for its open subtasks`);
});

it('a task turned into a design for a task it waits for is refused', async () => {
  const page = (await add({ title: 'Settings page' })).body;
  const draw = (await add({ title: 'Draw it', depends_on: [page.key] })).body;
  const patch = await call('PATCH', `/tasks/${draw.key}`, { type: 'design', for_task_id: page.key });
  expect(patch.status).toBe(400);
  expect(mdb.repos.tasks.get(page.id)!.depends_on).toEqual([]);
});

it('a loop stored before the check does not refuse other edits, and can be taken apart', async () => {
  const parent = (await add({ title: 'Import' })).body;
  const child = (await add({ title: 'Docs', parent_id: parent.key })).body;
  mdb.repos.tasks.update(child.id, { depends_on: [parent.id] });
  const same = { title: 'Docs of the import', parent_id: parent.key, depends_on: [parent.key] };
  expect((await call('PATCH', `/tasks/${child.key}`, same)).status).toBe(200);
  expect((await call('PATCH', `/tasks/${child.key}`, { depends_on: [] })).status).toBe(200);
});

describe('a closed task that is opened again (VM-2943)', () => {
  type Refusal = { error: { message: string } };
  /** Import with the cancelled subtask Docs, which was made to depend on Import while it was cancelled. */
  async function cancelledPair() {
    const parent = (await add({ title: 'Import' })).body;
    const child = (await add({ title: 'Docs', parent_id: parent.key })).body;
    expect((await call('POST', `/tasks/${child.key}/cancel`, {})).status).toBe(200);
    expect((await call('PATCH', `/tasks/${child.key}`, { depends_on: [parent.key] })).status).toBe(200);
    return { parent, child };
  }

  it('is refused while it would wait for its own parent, and opens once the link is gone', async () => {
    const { parent, child } = await cancelledPair();
    const loop = `${child.key} waits for ${parent.key} waits for ${child.key}`;
    const reopened = await call<Refusal>('POST', `/tasks/${child.key}/reopen`, {});
    expect(reopened.status).toBe(400);
    expect(reopened.body.error.message).toContain(`dependencies would form a cycle (${loop})`);
    const set = await call<Refusal>('PATCH', `/tasks/${child.key}`, {
      status: 'backlog',
      reason: 'the docs are needed after all',
    });
    expect(set.status).toBe(400);
    expect(set.body.error.message).toContain('cycle');
    expect(mdb.repos.tasks.get(child.id)!.status).toBe('cancelled');
    const both = await call('PATCH', `/tasks/${child.key}`, {
      status: 'ready',
      reason: 'the docs are needed after all',
      depends_on: [],
    });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect((await next()).task?.key).toBe(child.key);
  });

  it('a parent is refused when an open subtask waits for it', async () => {
    const parent = (await add({ title: 'Import' })).body;
    const child = (await add({ title: 'Docs', parent_id: parent.key })).body;
    expect((await call('POST', `/tasks/${parent.key}/cancel`, {})).status).toBe(200);
    expect((await call('PATCH', `/tasks/${child.key}`, { depends_on: [parent.key] })).status).toBe(200);
    expect((await call('POST', `/tasks/${parent.key}/reopen`, {})).status).toBe(400);
  });

  it.each(['done', 'review'] as const)('a dependency that is %s holds nobody back', async (status) => {
    const parent = (await add({ title: 'Import' })).body;
    const base = (await add({ title: 'Schema' })).body;
    const child = (await add({ title: 'Parser', parent_id: parent.key, depends_on: [base.key] })).body;
    mdb.repos.tasks.update(base.id, { status, depends_on: [parent.id] });
    mdb.repos.tasks.update(child.id, { status: 'done' });
    expect((await call('POST', `/tasks/${child.key}/reopen`, {})).status).toBe(200);
  });

  it('the Reopen of a duplicate notice is refused too and the notice stays open', async () => {
    const { parent, child } = await cancelledPair();
    const item = mdb.repos.inbox.create({
      project_id: child.project_id,
      type: 'proposal',
      title: `${child.key} cancelled as a duplicate`,
      options: [
        { key: 'keep', label: 'Keep cancelled' },
        { key: 'reopen', label: 'Reopen' },
      ],
      task_ids: [child.id, parent.id],
      dedup_key: `cancelled-duplicate:ready:${child.id}`,
      created_by: 'system',
    } as never);
    const answered = await call<Refusal>('POST', `/inbox/${item.id}/answer`, { option: 'reopen' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(400);
    expect(answered.body.error.message).toContain('cycle');
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('open');
    expect(mdb.repos.tasks.get(child.id)!.status).toBe('cancelled');
  });
});
