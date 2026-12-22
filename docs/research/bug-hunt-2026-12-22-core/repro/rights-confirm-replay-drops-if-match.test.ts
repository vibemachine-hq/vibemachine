// VM-2222: a call that needs the owner's approval loses its `If-Match`. The stored request (method, url, params,
// query, body) does not contain the header, the card does not show it and the replay on approval does not send it:
// a change made between the ask and the approval is overwritten although the caller asked for "only if version N".
// Expected: 409 version_conflict, nothing overwritten (docs/SPEC.md §17.1 "Writes accept If-Match: <version> →
// 409 version_conflict"; docs/API.md "Executed on approval": the stored request runs once, unchanged).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Confirmation, Task } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;
let mdb: MasterDatabase;
let app: App;
let owner: string;
let ctl: string;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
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

async function call<T>(method: string, url: string, token: string, body?: object, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body ? { payload: body } : {}),
  });
  return { status: res.statusCode, headers: res.headers, body: res.json() as T & { error?: { code: string; details?: { inbox_item_id?: string } } } };
}

/** The controller's call is asked, the owner edits meanwhile, then approves; returns the outcome of the execution. */
async function approve(id: string): Promise<Confirmation> {
  expect((await call('POST', `/inbox/${id}/answer`, owner, { option: 'approve' })).status).toBe(200);
  return (await call<Confirmation>('GET', `/confirmations/${id}?wait=5`, ctl)).body;
}

describe('If-Match of a call the owner approves later', () => {
  it('control: without a confirmation a stale If-Match is refused', async () => {
    const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const t = (await call<Task>('POST', `/projects/${p.id}/tasks`, owner, { title: 'First' })).body;
    expect((await call('PATCH', `/tasks/${t.id}`, owner, { title: 'Owner edit' })).status).toBe(200);
    const stale = await call('PATCH', `/tasks/${t.id}`, ctl, { title: 'Stale edit' }, { 'if-match': `"${t.version}"` });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'version_conflict']);
  });

  it('an `ask` edit of a task with If-Match does not overwrite the owner’s newer edit', async () => {
    const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const t = (await call<Task>('POST', `/projects/${p.id}/tasks`, owner, { title: 'First' })).body;
    const perm = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { global_controller: { tasks: { edit: 'ask' } } },
    });
    expect(perm.status).toBe(200);
    const asked = await call('PATCH', `/tasks/${t.id}`, ctl, { title: 'Controller edit' }, { 'if-match': `"${t.version}"` });
    expect([asked.status, asked.body.error?.code]).toEqual([409, 'confirmation_required']);
    expect((await call('PATCH', `/tasks/${t.id}`, owner, { title: 'Owner edit' })).status).toBe(200);
    const outcome = await approve(asked.body.error!.details!.inbox_item_id!);
    expect({ status: outcome.result?.status, title: mdb.repos.tasks.get(t.id)?.title }).toEqual({
      status: 409,
      title: 'Owner edit',
    });
  });
});
