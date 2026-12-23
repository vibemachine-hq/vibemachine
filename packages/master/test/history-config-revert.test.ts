// History revert of config (task VM-603): a revert goes through the rules of PATCH /config — owner-only keys stay the
// owner's, and danger switches are never turned back on by a revert (that needs the password, POST /config/danger).
import type { DangerState, HistoryUndoResult, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { sweepConfigLayers } from '../src/config/migrate.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let projectCtl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method: method as 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; message: string } } };
}
const configVersion = () => mdb.repos.config.get()?.version ?? 0;
const revert = (version: number, bearer = owner, entity = 'config', id = 'global') =>
  call('POST', '/history/revert', { entity, id, version }, bearer);
const active = async () => (await call<DangerState>('GET', '/config/danger')).body.active.map((a) => a.switch);

describe('history revert of config (VM-603)', () => {
  it('never turns a danger switch back on — not for the owner without the password, not for a controller', async () => {
    expect((await call('PATCH', '/config', { context: { repo_map_tokens: 1200 } })).status).toBe(200);
    const plain = configVersion();
    const on = await call('POST', '/config/danger', {
      switch: 'allow_security_changes',
      on: true,
      password: PASSWORD,
      revert_after_minutes: 60,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    const onVersion = configVersion();
    expect((await call('POST', '/config/danger', { switch: 'allow_security_changes', on: false })).status).toBe(200);
    expect(await active()).toEqual([]);

    const byOwner = await revert(onVersion);
    expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(403);
    expect(byOwner.body.error?.message).toMatch(/danger switches are turned on only with the owner password/);
    expect(byOwner.body.error?.message).toMatch(/a revert may only turn them off/);
    // A controller never writes the presets' markers at all.
    const byController = await revert(onVersion, globalCtl);
    expect(byController.status).toBe(403);
    expect(byController.body.error?.message).toMatch(/only the owner can change permissions_presets/);
    expect(await active()).toEqual([]);

    // Turning one off by a revert is fine (the owner reverts to the version before it was on).
    expect(
      (
        await call('POST', '/config/danger', {
          switch: 'allow_security_changes',
          on: true,
          password: PASSWORD,
          revert_after_minutes: 60,
        })
      ).status,
    ).toBe(200);
    const res = await revert(plain);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await active()).toEqual([]);
  });

  it("owner-only keys of the global layer stay the owner's through a revert", async () => {
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 3 } })).status).toBe(200);
    const three = configVersion();
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 5 } })).status).toBe(200);
    const refused = await revert(three, globalCtl);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toMatch(/only the owner can change workflow/);
    expect((await call<{ data: { workflow: { max_dev_runs: number } } }>('GET', '/config')).body).toBeTruthy();
    expect((mdb.repos.config.get()?.data as { workflow: { max_dev_runs: number } }).workflow.max_dev_runs).toBe(5);
    // The global controller may still revert what its standing rights cover; the owner reverts anything.
    expect((await revert(three)).status).toBe(200);
    expect((mdb.repos.config.get()?.data as { workflow: { max_dev_runs: number } }).workflow.max_dev_runs).toBe(3);
  });

  it("a project's config overrides follow the same rules through a project revert", async () => {
    expect((await call('PATCH', `/projects/${project.slug}/config`, { gates: ['deploy'] })).status).toBe(200);
    const before = mdb.repos.projects.get(project.id)!.version;
    expect((await call('PATCH', `/projects/${project.slug}/config`, { gates: ['deploy', 'publish'] })).status).toBe(
      200,
    );
    const refused = await revert(before, projectCtl, 'project', project.slug);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error?.message).toMatch(/only the owner can change gates/);
    expect((await revert(before, owner, 'project', project.slug)).status).toBe(200);
  });
});

describe('restoring config through the config service (VM-2025)', () => {
  const sweep = () => sweepConfigLayers({ repos: mdb.repos, transaction: mdb.transaction, now: mdb.clock! });
  const events = (type: string) => mdb.repos.events.list({ type });

  it.each(['global', 'project'])('checks legacy switches after migration and before writing %s', async (layer) => {
    const global = layer === 'global';
    const old = { controllers: global ? { allow_approvals: true } : { allow_all: true } };
    const save = (doc: Record<string, unknown>) =>
      global
        ? mdb.repos.config.put(doc as never)
        : mdb.repos.projects.update(project.id, { config_overrides: doc as never });
    const version = () => (global ? configVersion() : mdb.repos.projects.get(project.id)!.version);
    save(old);
    const target = version();
    save({});
    sweep();
    const before = version();
    const response = await call('POST', '/history/revert', {
      entity: global ? 'config' : 'project',
      id: global ? 'global' : project.id,
      version: target,
      confirm_danger: true,
    });
    expect(response.status).toBe(403);
    expect(version()).toBe(before);
    sweep();
    expect(await active()).toEqual([]);
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({});
  });

  it('respects explicit security denies on both revert and applied undo', async () => {
    const policy = (value: string) => ({ network: { default: { policy: value } } });
    expect(
      (
        await call('PATCH', '/config', {
          permissions: { global_controller: { config: { write_security: 'deny' } } },
          ...policy('full'),
        })
      ).status,
    ).toBe(200);
    const v = configVersion();
    expect((await call('PATCH', '/config', policy('none'))).status).toBe(200);
    const change = mdb.repos.history.list('config', 'global', 1)[0]!;
    expect((await revert(v, globalCtl)).status).toBe(403);
    const undo = { actor: change.actor, since: change.at, dry_run: false };
    const undone = await call('POST', '/history/undo', undo, globalCtl);
    expect(undone.status).toBe(200);
    expect(undone.body.items).toMatchObject([{ entity: 'config', action: 'skip', applied: false }]);
    expect(mdb.repos.config.get()?.data).toMatchObject(policy('none'));
    expect(configVersion()).toBe(change.version);
  });

  it.each(['global', 'project'])('undo skips owner-only keys of the %s layer and undoes the rest', async (layer) => {
    const global = layer === 'global';
    const url = global ? '/config' : `/projects/${project.slug}/config`;
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'First' });
    expect((await call('PATCH', url, { workflow: { max_dev_runs: 3 } })).status).toBe(200);
    // Everything from here on is undone.
    mdb.sqlite.prepare("UPDATE entity_history SET at = '2000-01-01T00:00:00.000Z'").run();
    expect((await call('PATCH', url, { workflow: { max_dev_runs: 5 } })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${task.id}`, { title: 'Second' })).status).toBe(200);
    const id = global ? 'global' : project.id;
    const stored = () => (global ? mdb.repos.config.get()?.data : mdb.repos.projects.get(project.id)?.config_overrides);
    const undo = async (dry_run: boolean, bearer: string) => {
      const body = { actor: 'owner', since: '2001-01-01T00:00:00.000Z', dry_run };
      const res = await call<HistoryUndoResult>('POST', '/history/undo', body, bearer);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return Object.fromEntries(res.body.items.map((i) => [i.entity_id, i]));
    };
    const version = () => (global ? configVersion() : mdb.repos.projects.get(project.id)!.version);
    const before = version();
    const changed = events('config.changed').length;
    for (const dry of [true, false]) {
      const plan = await undo(dry, globalCtl);
      expect(plan[id]).toMatchObject({
        action: 'skip',
        reason: expect.stringContaining('only the owner can change workflow') as string,
        applied: false,
      });
      expect(plan[task.id]).toMatchObject({ action: 'revert', applied: !dry });
    }
    expect(stored()).toMatchObject({ workflow: { max_dev_runs: 5 } });
    expect(version()).toBe(before);
    expect(events('config.changed')).toHaveLength(changed);
    expect(mdb.repos.tasks.get(task.id)?.title).toBe('First');
    // The owner's preview writes nothing, the owner's undo restores it.
    expect((await undo(true, owner))[id]).toMatchObject({ action: 'revert', applied: false });
    expect(version()).toBe(before);
    expect((await undo(false, owner))[id]).toMatchObject({ action: 'revert', applied: true });
    expect(stored()).toMatchObject({ workflow: { max_dev_runs: 3 } });
  });

  it('requires owner confirmation and audits restored dangerous grants', async () => {
    const grant = { permissions: { global_controller: { nodes: { host_exec: 'allow' } } } };
    expect((await call('PATCH', '/config?confirm_danger=1', grant)).status).toBe(200);
    const v = configVersion();
    expect((await call('PATCH', '/config', { permissions: null })).status).toBe(200);
    const audits = events('permissions.changed').length;
    const latest = mdb.repos.history.list('config', 'global', 1)[0]!;
    const undo = { actor: latest.actor, since: latest.at, confirm_danger: true };
    const preview = await call('POST', '/history/undo', undo);
    expect(preview.body).toMatchObject({
      dry_run: true,
      items: expect.arrayContaining([expect.objectContaining({ entity: 'config', applied: false, to_version: v })]),
    });
    expect(configVersion()).toBe(latest.version);
    // Without the confirmation the preview names it and applying is refused; a controller's undo skips it.
    const bare = { actor: latest.actor, since: latest.at };
    expect((await call('POST', '/history/undo', bare)).body.items).toMatchObject([
      { action: 'revert', reason: expect.stringContaining('confirm_danger') as string },
    ]);
    expect((await call('POST', '/history/undo', { ...bare, dry_run: false })).status).toBe(409);
    const skipped = await call('POST', '/history/undo', { ...undo, dry_run: false }, globalCtl);
    expect(skipped.body.items).toMatchObject([{ action: 'skip', applied: false }]);
    const refusal = await revert(v);
    expect(refusal.status).toBe(409);
    expect(refusal.body.error).toMatchObject({ details: { reason: 'dangerous_grant' } });
    expect(events('permissions.changed')).toHaveLength(audits);
    const body = { entity: 'config', id: 'global', version: v, confirm_danger: true };
    expect((await call('POST', '/history/revert', body, globalCtl)).status).toBe(403);
    expect((await call('POST', '/history/revert', body)).status).toBe(200);
    expect(events('permissions.changed')).toHaveLength(audits + 1);
    expect(mdb.repos.config.get()?.data).toMatchObject(grant);
  });

  it('publishes the changed paths and full access audit on layer replacement', async () => {
    const snapshot = { full_access: true, budget: { daily_usd: 5 }, tools: { preinstall: ['jq'] } };
    expect((await call('PATCH', '/config', snapshot)).status).toBe(200);
    const v = configVersion();
    expect(
      (
        await call('PATCH', '/config', {
          full_access: false,
          budget: { daily_usd: 50 },
          tools: { preinstall: null },
          context: { repo_map_tokens: 1200 },
        })
      ).status,
    ).toBe(200);
    const count = events('project.full_access').length;
    expect((await revert(v)).status).toBe(200);
    expect(events('project.full_access')).toHaveLength(count + 1);
    expect(mdb.repos.config.get()?.data).toEqual(snapshot);
    expect(events('config.changed').find((e) => e.data.reverted)?.data).toMatchObject({
      layer: 'global',
      paths: expect.arrayContaining(['budget.daily_usd', 'tools.preinstall', 'context.repo_map_tokens', 'full_access']),
    });
  });

  it('restores project fields and overrides in one version and publishes both events', async () => {
    const first = mdb.repos.projects.update(project.id, { name: 'Earlier', config_overrides: { full_access: true } })!;
    const second = mdb.repos.projects.update(project.id, { name: 'Now', config_overrides: { full_access: false } })!;
    expect((await revert(first.version, owner, 'project', project.id)).status).toBe(200);
    expect(mdb.repos.projects.get(project.id)).toMatchObject({
      name: 'Earlier',
      config_overrides: { full_access: true },
      version: second.version + 1,
    });
    for (const type of ['project.updated', 'config.changed'])
      expect(events(type).find((e) => e.data.reverted)?.project_id).toBe(project.id);
    expect(events('project.full_access')[0]?.project_id).toBe(project.id);
  });
});
