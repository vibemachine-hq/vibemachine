// A call the owner approves later keeps its `If-Match` (task VM-2297): the stored request, its fingerprint and the card
// carry the condition and the execution sends it, so a change made between the ask and the approval answers 409
// version_conflict instead of being overwritten. The owner_action cards of controller sessions (VM-1767) do the same.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CALL_CONTEXT_HEADER,
  encodeCallContext,
  type ChatRequest,
  type Confirmation,
  type Run,
  type Task,
} from '@vibem/shared';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

type App = Awaited<ReturnType<typeof buildApp>>;
let mdb: MasterDatabase;
let app: App;
let tokens: TokenService;
let owner: string;
let ctl: string;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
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

async function call<T>(
  method: string,
  url: string,
  token: string,
  body?: object,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body ? { payload: body } : {}),
  });
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.json() as T & { error?: { code: string; details?: { inbox_item_id?: string } } },
  };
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
    const asked = await call(
      'PATCH',
      `/tasks/${t.id}`,
      ctl,
      { title: 'Controller edit' },
      { 'if-match': `"${t.version}"` },
    );
    expect([asked.status, asked.body.error?.code]).toEqual([409, 'confirmation_required']);
    expect((await call('PATCH', `/tasks/${t.id}`, owner, { title: 'Owner edit' })).status).toBe(200);
    const id = asked.body.error!.details!.inbox_item_id!;
    expect(mdb.repos.inbox.get(id)?.context).toContain(`Only if still at version ${t.version}`);
    // The same call without the condition is another call: it gets its own card.
    const plain = await call('PATCH', `/tasks/${t.id}`, ctl, { title: 'Controller edit' });
    expect(plain.body.error?.details?.inbox_item_id).not.toBe(id);
    const outcome = await approve(id);
    expect(mdb.repos.inbox.get(id)?.context).toContain('nothing was overwritten');
    expect({ status: outcome.result?.status, title: mdb.repos.tasks.get(t.id)?.title }).toEqual({
      status: 409,
      title: 'Owner edit',
    });
  });

  it('an approved call whose condition still holds runs, and its reason travels with it', async () => {
    const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const grant = { permissions: { global_controller: { config: { write: 'ask' } } } };
    const perm = await call('PATCH', '/config?confirm_danger=1', owner, grant);
    expect(perm.status, JSON.stringify(perm.body)).toBe(200);
    const headers = {
      'if-match': `"${p.version}"`,
      [CALL_CONTEXT_HEADER]: encodeCallContext({ why: 'no root in test runs' })!,
    };
    const patch = { prompt_builder: { test: { forbid: ['sudo'] } } };
    const asked = await call('PATCH', `/projects/${p.id}/config`, ctl, patch, headers);
    expect(asked.body.error?.code, JSON.stringify(asked.body)).toBe('confirmation_required');
    const id = asked.body.error!.details!.inbox_item_id!;
    expect(mdb.repos.inbox.get(id)?.context).toContain('- Why: no root in test runs');
    const outcome = await approve(id);
    expect(outcome.result?.status, JSON.stringify(outcome)).toBe(200);
    expect(mdb.repos.projects.get(p.id)?.config_overrides).toMatchObject(patch);
    expect(mdb.repos.history.list('project', p.id)[0]?.reason).toBe('no root in test runs');
  });

  it('an owner-only call of a controller session, applied from its card, does not overwrite the owner’s newer edit', async () => {
    const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const session = {
      project_id: p.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    };
    const run = mdb.repos.runs.create(session as never) as Run;
    const token = tokens.create({ scope: `controller:${p.id}`, name: `run ${run.id}` }).secret;
    const url = `/projects/${p.id}/config`;
    const limit = () =>
      (mdb.repos.projects.get(p.id)!.config_overrides as { workflow?: { max_dev_runs?: number } }).workflow;
    expect((await call('PATCH', url, owner, { workflow: { max_dev_runs: 2 } })).status).toBe(200);
    const seen = { 'if-match': `"${mdb.repos.projects.get(p.id)!.version}"` };
    const refused = await call<{ error: { details: { owner_action_request: string } } }>(
      'PATCH',
      url,
      token,
      { workflow: { max_dev_runs: 3 } },
      seen,
    );
    expect(refused.status).toBe(403);
    const card = refused.body.error.details.owner_action_request;
    expect(card, JSON.stringify(refused.body)).toBeTruthy();

    const spec = (await call<ChatRequest>('GET', `/chat-requests/${card}`, owner)).body.spec as { what: string };
    expect(spec).toMatchObject({ if_match: seen['if-match'] });
    expect(spec.what).toContain('Only if still at version');

    // The owner sets another value first; the same condition is refused for everybody who sends it now.
    expect((await call('PATCH', url, owner, { workflow: { max_dev_runs: 6 } })).status).toBe(200);
    expect((await call('PATCH', url, owner, { workflow: { max_dev_runs: 3 } }, seen)).status).toBe(409); // control
    const applied = await call<ChatRequest>('POST', `/chat-requests/${card}/answer`, owner, {
      answer: { decision: 'apply' },
    });
    expect(limit(), JSON.stringify(applied.body)).toEqual({ max_dev_runs: 6 });
  });
});
