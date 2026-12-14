// Accounts API (task 41, SPEC §4.9): CRUD by id or name, credential validation, versions, owner only.
import type { Account, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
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
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Account>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('/accounts', () => {
  it('creates, reads, updates and deletes accounts by id or name', async () => {
    expect(
      (
        await call('POST', '/accounts', {
          provider: 'claude',
          name: 'claude-main',
          kind: 'subscription',
          secret: 'CLAUDE_SETUP_TOKEN',
        })
      ).status,
    ).toBe(404);
    expect((await call('POST', '/secrets', { name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-xyz123' })).status).toBe(
      201,
    );
    const created = await call('POST', '/accounts', {
      provider: 'claude',
      name: 'claude-main',
      kind: 'subscription',
      secret: 'CLAUDE_SETUP_TOKEN',
      allowed_projects: ['alpha'],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ secret: 'CLAUDE_SETUP_TOKEN', allowed_projects: [project.id], version: 1 });
    expect(
      (await call('POST', '/accounts', { provider: 'codex', name: 'codex-pi', kind: 'subscription' })).status,
    ).toBe(201);
    expect(
      (await call('POST', '/accounts', { provider: 'codex', name: 'codex-pi', kind: 'subscription' })).status,
    ).toBe(409);
    expect((await call('POST', '/accounts', { provider: 'codex', name: 'k', kind: 'api_key' })).status).toBe(400);

    const list = await call<{ items: Account[] }>('GET', '/accounts?filter[provider]=codex');
    expect(list.body.items.map((a) => a.name)).toEqual(['codex-pi']);
    expect((await call('GET', '/accounts/claude-main')).body.id).toBe(created.body.id);
    expect((await call('GET', `/accounts/${created.body.id}`)).body.name).toBe('claude-main');
    expect((await call('GET', '/accounts/nope')).status).toBe(404);
    // A vault secret that is gone shows as `secret_missing` (VM-1323); present again, the flag goes.
    expect((await call('GET', '/accounts/claude-main')).body).not.toHaveProperty('secret_missing');
    expect((await call('DELETE', '/secrets/CLAUDE_SETUP_TOKEN')).status).toBe(200);
    expect((await call('GET', '/accounts/claude-main')).body).toMatchObject({ secret_missing: true });
    const all = await call<{ items: Account[] }>('GET', '/accounts');
    expect(all.body.items.find((a) => a.name === 'claude-main')?.secret_missing).toBe(true);
    expect(all.body.items.find((a) => a.name === 'codex-pi')).not.toHaveProperty('secret_missing');
    expect((await call('POST', '/secrets', { name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-xyz123' })).status).toBe(
      201,
    );

    const stale = await call('PATCH', '/accounts/claude-main', { priority: 5 }, owner, { 'if-match': '"7"' });
    expect(stale.status).toBe(409);
    const patched = await call('PATCH', '/accounts/claude-main', { priority: 5, allowed_projects: [] }, owner, {
      'if-match': '"1"',
    });
    expect(patched.body).toMatchObject({ priority: 5, allowed_projects: [], version: 2 });
    expect((await call('PATCH', '/accounts/codex-pi', { secret: 'CLAUDE_SETUP_TOKEN' })).status).toBe(400);
    expect((await call('PATCH', '/accounts/codex-pi', { state: 'invalid' })).status).toBe(400);
    // Per-node login state (task 215): `{state: ok, node}` clears one node; `node` alone is refused.
    const pi = mdb.repos.nodes.create({
      name: 'pi',
      url: 'http://pi',
      arch: 'arm64',
      labels: {},
      capabilities: {},
    } as never);
    const codexPi = mdb.repos.accounts.getByName('codex-pi')!;
    mdb.repos.accounts.update(codexPi.id, {
      node_states: { [pi.id]: { state: 'invalid', reason: 'used', invalid_at: null, last_ok_at: null } },
    });
    expect((await call('PATCH', '/accounts/codex-pi', { node: 'pi' })).status).toBe(400);
    const cleared = await call('PATCH', '/accounts/codex-pi', { state: 'ok', node: 'pi' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.node_states).toEqual({});

    expect((await call('DELETE', '/accounts/codex-pi')).body).toEqual({ ok: true });
    expect((await call('GET', '/accounts/codex-pi')).status).toBe(404);
    const audit = mdb.repos.events.list({ types: ['account'] }).map((e) => e.type);
    expect(audit.sort()).toEqual([
      'account.created',
      'account.created',
      'account.deleted',
      'account.state',
      'account.updated',
    ]);
  });

  it('colours: new accounts get unused palette indices; PATCH changes one; out of range is refused (task VM-348)', async () => {
    const add = (name: string, extra: object = {}) =>
      call('POST', '/accounts', { provider: 'codex', name, kind: 'subscription', ...extra });
    const a = await add('codex-a');
    const b = await add('codex-b');
    expect([a.status, a.body.color, b.body.color]).toEqual([201, 0, 1]);
    expect((await add('codex-c', { color: 63 })).body.color).toBe(63);
    expect((await add('codex-d', { color: 64 })).status).toBe(400);
    const patched = await call('PATCH', '/accounts/codex-a', { color: 12 });
    expect([patched.status, patched.body.color]).toEqual([200, 12]);
    expect((await call('GET', '/accounts/codex-a')).body.color).toBe(12);
    expect((await call('PATCH', '/accounts/codex-a', { color: -1 })).status).toBe(400);
    expect((await call('PATCH', '/accounts/codex-a', { color: 1.5 })).status).toBe(400);
    expect((await add('codex-e')).body.color).toBe(0);
  });

  it('is owner only, except that the global controller reads accounts and edits their metadata (tasks 427, VM-346)', async () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('GET', '/accounts', undefined, runToken)).status).toBe(403);
    expect(
      (await call('POST', '/accounts', { provider: 'codex', name: 'x', kind: 'subscription' }, runToken)).status,
    ).toBe(403);
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'main', kind: 'subscription' });
    const global = tokens.create({ scope: 'controller:global' }).secret;
    const listed = await call('GET', '/accounts', undefined, global);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain('main');
    expect((await call('GET', `/accounts/${acc.id}`, undefined, global)).status).toBe(200);
    // Metadata yes (VM-346), the credential never.
    const meta = await call(
      'PATCH',
      `/accounts/${acc.id}`,
      { priority: 5, color: 9, allowed_projects: [project.slug] },
      global,
    );
    expect(meta.status, JSON.stringify(meta.body)).toBe(200);
    expect(meta.body).toMatchObject({ priority: 5, color: 9 });
    expect(mdb.repos.events.list({ type: 'account.updated' }).at(-1)?.actor).toBe('controller:global');
    for (const body of [{ credential: 'sk-x' }, { secret: 'OTHER' }]) {
      expect((await call('PATCH', `/accounts/${acc.id}`, body, global)).status, JSON.stringify(body)).toBe(403);
    }
    expect((await call('DELETE', `/accounts/${acc.id}`, undefined, global)).status).toBe(403);
    expect(
      (await call('POST', '/accounts', { provider: 'codex', name: 'y', kind: 'subscription' }, global)).status,
    ).toBe(403);
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('GET', '/accounts', undefined, ctl)).status).toBe(403);
    expect((await call('GET', `/accounts/${acc.id}`, undefined, ctl)).status).toBe(403);
    expect((await call('PATCH', `/accounts/${acc.id}`, { priority: 1 }, ctl)).status).toBe(403);
    expect((await call('PATCH', `/accounts/${acc.id}`, { priority: 1 }, runToken)).status).toBe(403);
  });

  it('enabled (VM-739): new accounts are on; the owner switches off and on; controllers are refused', async () => {
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'main', kind: 'subscription' });
    expect((await call('GET', `/accounts/${acc.id}`)).body.enabled).toBe(true);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    const refused = await call<{ error: { message: string } }>(
      'PATCH',
      `/accounts/${acc.id}`,
      { enabled: false },
      global,
    );
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain('only the owner can change enabled');
    const off = await call('PATCH', '/accounts/main', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ enabled: false, state: 'ok' });
    const last = () => mdb.repos.events.list({ type: 'account.updated', order: 'asc' }).at(-1)?.summary;
    expect(last()).toBe('account main switched off');
    // The same value again changes nothing.
    const version = off.body.version;
    expect((await call('PATCH', '/accounts/main', { enabled: false })).body.version).toBe(version);
    const on = await call('PATCH', '/accounts/main', { enabled: true, priority: 3 });
    expect(on.body).toMatchObject({ enabled: true, priority: 3 });
    expect(last()).toBe('account main switched on, updated (priority)');
    expect((await call('PATCH', '/accounts/main', { enabled: 'no' })).status).toBe(400);
  });
});

describe('account choice from account priority only (VM-1728)', () => {
  it('the retired account keys are taken out of a patch with a note each; accounts never touch the config', async () => {
    expect(
      (await call('POST', '/accounts', { provider: 'claude', name: 'claude-pi', kind: 'subscription' })).status,
    ).toBe(201);
    expect(mdb.repos.config.get()).toBeUndefined();
    const patched = await call<{ deprecated?: { key: string; note: string }[]; data: Record<string, unknown> }>(
      'PATCH',
      '/config',
      {
        limits: {
          on_limit: 'ask',
          account_order: ['claude-pi'],
          account_strategy: 'order',
          accounts: { merge: ['ghost'] },
          reserved_accounts: ['claude-pi'],
        },
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.body.deprecated?.map((d) => d.key)).toEqual([
      'limits.account_order',
      'limits.account_strategy',
      'limits.accounts.merge',
      'limits.reserved_accounts',
    ]);
    expect(patched.body.data).toEqual({ limits: { on_limit: 'ask' } });
    const effective = await call<{ effective: { limits: Record<string, unknown> } }>('GET', '/config?effective=1');
    expect(Object.keys(effective.body.effective.limits).sort()).toEqual(['on_limit', 'pacing', 'wait']);
    // Project layers too.
    const project = await call<{ deprecated?: { key: string }[] }>('PATCH', '/projects/alpha/config', {
      limits: { accounts: { test: ['claude-pi'] } },
    });
    expect(project.status).toBe(200);
    expect(project.body.deprecated?.map((d) => d.key)).toEqual(['limits.accounts.test']);
    expect((await call('DELETE', '/accounts/claude-pi')).status).toBe(200);
    expect(mdb.repos.config.get()?.data).toEqual({ limits: { on_limit: 'ask' } });
  });

  it('a master whose start seeds the scheduler setting starts (the reference check is wired after accounts)', async () => {
    const seeded = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_SCHEDULER: '0' }),
      logger: pino({ level: 'silent' }),
      db: memoryDb(),
      tokens,
    });
    await seeded.close();
  });
});
