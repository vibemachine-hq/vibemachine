// Permissions 'ask' (task VM-899, part of VM-864): a capability set to ask makes the call answer 409
// confirmation_required with an owner approval card (who, role, capability, layer, the exact call); the owner approves
// and the caller's repeat of exactly that call (X-Vibem-Confirm) is carried out once; reject refuses it. Works for
// route capabilities and for those a service resolves (task actions, config security keys).
import type { InboxItem, PermissionRole, PermissionRoleDoc, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  // One test session (the default is 2 since VM-1723): test runs keep the role test and claim nothing.
  mdb.repos.projects.update(project.id, { config_overrides: { workflow: { max_merge_test_runs: 1 } } } as never);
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

type Res = {
  status: number;
  body: Record<string, unknown> & { error?: { code: string; message: string; details?: Record<string, unknown> } };
};
async function call(method: string, url: string, bearer: string, payload?: object, confirm?: string): Promise<Res> {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...(confirm ? { 'x-vibem-confirm': confirm } : {}) },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.body ? res.json() : {} };
}

function runToken(mode: string): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

async function setPermissions(role: PermissionRole, doc: PermissionRoleDoc, layer: 'global' | 'project' = 'global') {
  const url = layer === 'project' ? `/projects/${project.id}/config` : '/config';
  const res = await call('PATCH', url, owner, { permissions: { [role]: doc } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** The card of a 409 confirmation_required. */
function cardOf(res: Res): InboxItem {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body.error?.code).toBe('confirmation_required');
  const id = res.body.error?.details?.inbox_item_id as string;
  return mdb.repos.inbox.get(id) as InboxItem;
}

const answer = (id: string, option: 'approve' | 'reject', bearer = owner) =>
  call('POST', `/inbox/${id}/answer`, bearer, { option });

describe("permissions 'ask'", () => {
  it('a route capability: card → owner approves → the repeat is carried out once', async () => {
    const run = runToken('research');
    await setPermissions('research', { memory: { write: 'ask' } });
    const body = { title: 'Port map', body: 'web 3100', kind: 'fact' };
    const first = await call('POST', `/projects/${project.id}/memory`, run.token, body);
    const card = cardOf(first);
    expect(first.body.error?.details).toMatchObject({
      reason: 'permission_ask',
      capability: 'memory.write',
      role: 'research',
    });
    expect(card).toMatchObject({ type: 'approval', gate: 'confirm', project_id: project.id, status: 'open' });
    expect(card.title).toMatch(/^Allow once: /);
    expect(card.context).toContain(`run:${run.id}`);
    expect(card.context).toContain('memory.write');
    expect(card.context).toContain('Research runs');
    expect(card.context).toContain('global layer');
    expect(mdb.repos.memory.list(project.id)).toHaveLength(0);

    // Asking again while the card is open: the same card, nothing carried out.
    expect(cardOf(await call('POST', `/projects/${project.id}/memory`, run.token, body)).id).toBe(card.id);
    const pending = await call('POST', `/projects/${project.id}/memory`, run.token, body, card.id);
    expect(pending.body.error?.code).toBe('confirmation_pending');

    // A controller cannot approve it; the owner can.
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await answer(card.id, 'approve', ctl)).status).toBe(403);
    expect((await answer(card.id, 'approve')).status).toBe(200);

    // Another call does not ride on the approval.
    const other = await call('POST', `/projects/${project.id}/memory`, run.token, { ...body, title: 'x' }, card.id);
    expect(other.body.error?.code).toBe('confirmation_invalid');

    const done = await call('POST', `/projects/${project.id}/memory`, run.token, body, card.id);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(mdb.repos.memory.list(project.id)).toHaveLength(1);
    // One use (VM-1035: executed on approval): a repeat answers the stored result, nothing is written again.
    const again = await call('POST', `/projects/${project.id}/memory`, run.token, body, card.id);
    expect(again.status).toBe(201);
    expect(mdb.repos.memory.list(project.id)).toHaveLength(1);
  });

  it('reject refuses the call', async () => {
    const run = runToken('dev');
    await setPermissions('dev', { memory: { write: 'ask' } });
    const body = { title: 'T', body: 'B', kind: 'fact' };
    const card = cardOf(await call('POST', `/projects/${project.id}/memory`, run.token, body));
    expect((await answer(card.id, 'reject')).status).toBe(200);
    const res = await call('POST', `/projects/${project.id}/memory`, run.token, body, card.id);
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe('confirmation_rejected');
  });

  it('ask opens a route outside the role’s scope after approval (dev: the run list)', async () => {
    const run = runToken('dev');
    await setPermissions('dev', { runs: { read: 'ask' } }, 'project');
    const card = cardOf(await call('GET', `/runs?project=${project.id}`, run.token));
    expect(card.context).toContain('project layer');
    await answer(card.id, 'approve');
    expect((await call('GET', `/runs?project=${project.id}`, run.token, undefined, card.id)).status).toBe(200);
  });

  it('a service capability: a test run starting a task with tasks.start = ask', async () => {
    const run = runToken('test');
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Ready',
      status: 'ready',
      created_by: 'owner',
    } as never) as Task;
    await setPermissions('test', { tasks: { start: 'ask' } });
    const card = cardOf(await call('POST', `/tasks/${task.id}/start`, run.token));
    expect(card.context).toContain('tasks.start');
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
    await answer(card.id, 'approve');
    const res = await call('POST', `/tasks/${task.id}/start`, run.token, undefined, card.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('in_progress');
  });

  it('config security keys with config.write_security = ask; other keys do not ask', async () => {
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    await setPermissions('project_controller', { config: { write_security: 'ask' } });
    const plain = await call('PATCH', `/projects/${project.id}/config`, ctl, {
      review: { complete_parent_on: 'review' },
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    const patch = { docker_in_run: { enabled: true } };
    const card = cardOf(await call('PATCH', `/projects/${project.id}/config`, ctl, patch));
    expect(card.context).toContain('config.write_security');
    await answer(card.id, 'approve');
    const res = await call('PATCH', `/projects/${project.id}/config`, ctl, patch, card.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
