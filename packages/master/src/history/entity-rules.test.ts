// A history revert or undo follows the rules of the entity's own route (VM-2230, VM-2345, VM-2346): pipelines keep
// their write rule, a project's status moves only through its actions, and explicit permission denials apply.
import type { HistoryUndoResult, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let shopCtl: string;
let shop: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const tokens = new TokenService({ repos: mdb.repos });
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  shopCtl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: string, url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method: method as 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json<T & { error?: { code: string; details?: object } }>() };
}
const ok = async <T = Record<string, unknown>>(...args: Parameters<typeof call>) => {
  const res = await call<T>(...args);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
};
const revert = (bearer: string, entity: string, id: string, version: number) =>
  call('POST', '/history/revert', bearer, { entity, id, version });
const undo = (bearer: string, actor: string, dry_run = false) =>
  call<HistoryUndoResult>('POST', '/history/undo', bearer, { actor, since: '2000-01-01T00:00:00.000Z', dry_run });
const setPermissions = (permissions: object) => ok('PATCH', '/config?confirm_danger=1', owner, { permissions });
const shopActor = () => `controller:${shop.id}`;

describe('pipelines', () => {
  const steps = (run: string) => [{ name: 'up', target: { http: { url: `https://app.example.com/${run}` } } }];
  const state = (id: string) => {
    const p = mdb.repos.pipelines.get(id)!;
    return { enabled: p.enabled, url: p.steps[0]!.target.http!.url };
  };
  const now = { enabled: false, url: 'https://app.example.com/new' };

  /** Version 1 is enabled and calls `old`, version 2 is disabled and calls `new`. */
  async function pipeline(project?: string): Promise<string> {
    const made = await ok<{ id: string }>('POST', '/pipelines', owner, {
      ...(project ? { project } : {}),
      name: 'release',
      steps: steps('old'),
    });
    await ok('PATCH', `/pipelines/${made.id}`, owner, { steps: steps('new'), enabled: false });
    return made.id;
  }

  it('a global pipeline is reverted by the owner only', async () => {
    const id = await pipeline();
    expect((await call('PATCH', `/pipelines/${id}`, globalCtl, { enabled: true })).status).toBe(403);
    expect((await revert(globalCtl, 'pipeline', id, 1)).status).toBe(403);
    expect(state(id)).toEqual(now);
    expect((await revert(owner, 'pipeline', id, 1)).status).toBe(200);
    expect(state(id)).toEqual({ enabled: true, url: 'https://app.example.com/old' });
  });

  it('an undo skips a global pipeline for the global controller, in the preview too', async () => {
    const id = await pipeline();
    // Only the change is in the range: the pipeline is reverted, not a creation.
    const { at, version } = mdb.repos.history.list('pipeline', id, 1)[0]!;
    mdb.repos.pipelines.update(id, { description: 'later' });
    const actor = mdb.repos.history.list('pipeline', id, 1)[0]!.actor;
    expect(version).toBe(2);
    for (const dry_run of [true, false]) {
      const res = await call<HistoryUndoResult>('POST', '/history/undo', globalCtl, { actor, since: at, dry_run });
      expect(res.status).toBe(200);
      const item = res.body.items.find((i) => i.entity_id === id);
      expect(item).toMatchObject({ action: 'skip', applied: false });
    }
    expect(state(id)).toEqual(now);
  });

  it("a project's pipeline needs pipelines.edit", async () => {
    const id = await pipeline('shop');
    await setPermissions({ project_controller: { pipelines: { edit: 'deny' } } });
    const refused = await revert(shopCtl, 'pipeline', id, 1);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.details).toMatchObject({ reason: 'permission_denied', capability: 'pipelines.edit' });
    expect(state(id)).toEqual(now);
    await setPermissions({ project_controller: { pipelines: { edit: null } } });
    expect((await revert(shopCtl, 'pipeline', id, 1)).status).toBe(200);
  });
});

describe('project status', () => {
  const status = () => mdb.repos.projects.get(shop.id)!.status;
  const versionWith = (s: string) =>
    mdb.repos.history.list('project', shop.id, 100).find((v) => v.data.status === s)!.version;

  it('nothing in a trashed project is reverted or undone', async () => {
    const task = await ok<{ id: string }>('POST', '/projects/shop/tasks', shopCtl, { title: 'Keep me' });
    await ok('PATCH', '/projects/shop', globalCtl, { description: 'Before the deletion' });
    await ok('DELETE', '/projects/shop', owner, { confirm: 'shop' });
    for (const bearer of [owner, globalCtl]) {
      const res = await revert(bearer, 'project', shop.id, versionWith('active'));
      expect(res.status).toBe(409);
      expect(res.body.error?.details).toMatchObject({ reason: 'project_deleted' });
    }
    for (const actor of ['owner', shopActor()]) {
      const res = await undo(globalCtl, actor);
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeGreaterThan(0);
      expect(res.body.items.filter((i) => i.applied)).toEqual([]);
    }
    expect(status()).toBe('deleted');
    expect(mdb.repos.tasks.get(task.id)?.title).toBe('Keep me');
  });

  it('a revert to a trashed or archived version restores the fields, not the status', async () => {
    await ok('DELETE', '/projects/shop', owner, { confirm: 'shop' });
    await ok('POST', '/projects/shop/restore', owner);
    await ok('POST', '/projects/shop/archive', owner);
    await ok('POST', '/projects/shop/resume', owner);
    await ok('PATCH', '/projects/shop', owner, { description: 'new' });
    for (const s of ['deleted', 'archived']) {
      expect((await revert(shopCtl, 'project', shop.id, versionWith(s))).status).toBe(200);
      expect(mdb.repos.projects.get(shop.id)).toMatchObject({ status: 'active', purge_at: null, description: '' });
    }
  });

  it('an undo of a status change alone is skipped', async () => {
    await ok('POST', '/projects/shop/pause', shopCtl);
    const res = await undo(owner, shopActor());
    expect(res.body.items).toMatchObject([{ entity: 'project', action: 'skip', applied: false }]);
    expect(status()).toBe('paused');
  });
});

describe('explicit denials', () => {
  it('undo keeps a created task without tasks.delete', async () => {
    const { id } = await ok<{ id: string }>('POST', '/projects/shop/tasks', shopCtl, { title: 'Keep me' });
    await setPermissions({ global_controller: { tasks: { delete: 'deny' } } });
    expect((await call('DELETE', `/tasks/${id}`, globalCtl)).status).toBe(403);
    expect((await undo(globalCtl, shopActor())).body.items).toMatchObject([{ action: 'skip', applied: false }]);
    expect(mdb.repos.tasks.get(id)?.title).toBe('Keep me');
    expect((await undo(owner, shopActor())).body.items).toMatchObject([{ action: 'delete', applied: true }]);
  });

  it('undo is refused without tasks.history_revert', async () => {
    const { id } = await ok<{ id: string }>('POST', '/projects/shop/tasks', owner, { title: 'First' });
    await ok('PATCH', `/tasks/${id}`, shopCtl, { title: 'Second' });
    await setPermissions({ global_controller: { tasks: { history_revert: 'deny' } } });
    expect((await revert(globalCtl, 'task', id, 1)).status).toBe(403);
    expect((await undo(globalCtl, shopActor())).status).toBe(403);
    expect(mdb.repos.tasks.get(id)?.title).toBe('Second');
  });

  it('an explicit allow of tasks.history_revert does not open undo to a project controller', async () => {
    await setPermissions({ project_controller: { tasks: { history_revert: 'allow' } } });
    expect((await undo(shopCtl, 'owner', true)).status).toBe(403);
  });

  it('undo with tasks.edit on ask previews the item and changes nothing before the approval', async () => {
    const { id } = await ok<{ id: string }>('POST', '/projects/shop/tasks', owner, { title: 'First' });
    await ok('PATCH', `/tasks/${id}`, shopCtl, { title: 'Second' });
    await setPermissions({ global_controller: { tasks: { edit: 'ask' } } });
    const preview = (await undo(globalCtl, shopActor(), true)).body.items;
    expect(preview).toMatchObject([{ action: 'revert', reason: expect.stringContaining('approval') as string }]);
    const res = await undo(globalCtl, shopActor());
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe('confirmation_required');
    expect(mdb.repos.tasks.get(id)?.title).toBe('Second');
  });

  it('a task revert asks for the capabilities of the fields it changes', async () => {
    const { id } = await ok<{ id: string }>('POST', '/projects/shop/tasks', owner, { title: 'First', priority: 3 });
    await ok('PATCH', `/tasks/${id}`, owner, { priority: 0 });
    await ok('PATCH', `/tasks/${id}`, owner, { title: 'Second' });
    await setPermissions({ project_controller: { tasks: { priority: 'deny' } } });
    expect((await revert(shopCtl, 'task', id, 1)).status).toBe(403);
    expect(mdb.repos.tasks.get(id)).toMatchObject({ title: 'Second', priority: 0 });
    expect((await revert(shopCtl, 'task', id, 2)).status).toBe(200);
    expect(mdb.repos.tasks.get(id)).toMatchObject({ title: 'First', priority: 0 });
  });

  it('skills, milestones and projects need their edit capability', async () => {
    const text = (d: string) => `---\nname: deploy\ndescription: ${d}\n---\nSteps.`;
    const skill = await ok<{ id: string }>('POST', '/skills', owner, { project: 'shop', content: text('first') });
    await ok('PATCH', `/skills/${skill.id}`, owner, { content: text('second') });
    const m = await ok<{ id: string; key: string }>('POST', '/projects/shop/milestones', owner, { title: 'M one' });
    await ok('PATCH', `/projects/shop/milestones/${m.key}`, owner, { title: 'M two' });
    await ok('PATCH', '/projects/shop', owner, { description: 'new' });
    await setPermissions({
      project_controller: { skills: { edit: 'deny' }, milestones: { edit: 'deny' }, config: { write: 'deny' } },
    });
    for (const [entity, id] of [
      ['skill', skill.id],
      ['milestone', m.id],
      ['project', shop.id],
    ] as const) {
      expect((await revert(shopCtl, entity, id, 1)).status, entity).toBe(403);
    }
    expect(mdb.repos.skills.get(skill.id)).toMatchObject({ description: 'second' });
    expect(mdb.repos.milestones.get(m.id)).toMatchObject({ title: 'M two' });
    expect(mdb.repos.projects.get(shop.id)).toMatchObject({ description: 'new' });
  });
});
