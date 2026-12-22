// VM-2222: a history revert or undo of a task answers 200 and shows up as "reverted to version N", but leaves the
// task's `size`, `paths`, `verification` and `for_task_id` as they are: the list of restored fields was not extended when
// these fields were added (VM-1659, VM-1643, VM-1746, VM-225). A wrong size keeps choosing the wrong model.
// Expected (SPEC §17.18, API.md POST /history/revert): "old content applied as a new version", only the status is
// excepted; undo restores the version before the actor's change.
import type { HistoryDiff, HistoryUndoResult, Project, Task } from '@vibem/shared';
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

const BEFORE = { size: 'S', paths: ['packages/web/**'], verification: 'check on a phone' } as const;
const AFTER = { size: 'L', paths: ['packages/node/**'], verification: null } as const;
const fields = (t: Task) => ({
  priority: t.priority,
  size: t.size,
  paths: t.paths,
  verification: t.verification ?? null,
});
const make = async () => {
  const t = await call<Task>('POST', `/projects/${project.slug}/tasks`, { title: 'Button', priority: 2, ...BEFORE });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  return t.body;
};

describe('VM-2222 fields a task revert restores', () => {
  it('POST /history/revert restores every field the edit changed', async () => {
    const t = await make();
    expect((await call('PATCH', `/tasks/${t.key}`, { priority: 0, ...AFTER })).status).toBe(200);
    const back = await call('POST', '/history/revert', { entity: 'task', id: t.id, version: 1 });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(fields((await call<Task>('GET', `/tasks/${t.key}`)).body)).toEqual({ priority: 2, ...BEFORE });
    const diff = (await call<HistoryDiff>('GET', `/history/diff?entity=task&id=${t.id}&from=1&to=3`)).body;
    expect(diff.changes.map((c) => c.field)).toEqual([]);
  });

  it('POST /history/revert restores the asking task of a research task', async () => {
    const asking = await make();
    const research = await call<Task>('POST', `/projects/${project.slug}/tasks`, {
      title: 'Which library?',
      type: 'research',
      for_task_id: asking.key,
    });
    expect(research.status, JSON.stringify(research.body)).toBe(201);
    expect((await call('PATCH', `/tasks/${research.body.key}`, { for_task_id: null })).status).toBe(200);
    const back = await call('POST', '/history/revert', { entity: 'task', id: research.body.id, version: 1 });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(db.repos.tasks.get(research.body.id)!.for_task_id).toBe(asking.id);
  });

  it('undo of a change of the size alone brings the size back', async () => {
    const t = await make();
    const edited = await call<Task>('PATCH', `/tasks/${t.key}`, { size: 'L' });
    const undone = await call<HistoryUndoResult>('POST', '/history/undo', {
      actor: 'owner',
      since: edited.body.updated_at,
      dry_run: false,
    });
    expect(undone.body.items).toMatchObject([{ entity: 'task', action: 'revert', applied: true }]);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.size).toBe('S');
  });
});
