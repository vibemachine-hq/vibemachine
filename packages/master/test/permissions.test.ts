// Permissions foundation (task VM-897, part of VM-864): GET /permissions explains values and their layer; only the
// owner changes permissions.* — controllers (also with config-write, allow_all, allow_security_changes or danger mode)
// and runs cannot widen any role's rights.
import type { PermissionsView, Project } from '@vibem/shared';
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
let ctl: string;
let globalCtl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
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

async function call<T = PermissionsView>(method: 'GET' | 'PATCH', url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; message: string } } };
}
const entry = (v: PermissionsView, role: string, cap: string) =>
  v.roles.find((r) => r.role === role)!.entries.find((e) => e.capability === cap)!;
const runToken = (p: Project, mode = 'dev') => {
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return tokens.create({ scope: `run:${run.id}` }).secret;
};

describe('GET /permissions', () => {
  it('shipped defaults, then the owner’s global and project layers with the deciding key', async () => {
    const plain = await call('GET', '/permissions', owner);
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(plain.body.roles.map((r) => r.role)).toContain('global_controller');
    expect(entry(plain.body, 'dev', 'tasks.cancel')).toMatchObject({
      value: 'deny',
      source: 'default',
      key: null,
      default: 'deny',
      group: 'tasks',
    });
    expect(plain.body.roles.every((r) => r.changed === 0)).toBe(true);

    const g = await call('PATCH', '/config', owner, { permissions: { dev: { tasks: { cancel: 'allow' } } } });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    const p = await call('PATCH', '/projects/demo/config', owner, { permissions: { dev: { git: { '*': 'deny' } } } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const view = (await call('GET', '/permissions?project=demo&role=dev', owner)).body;
    expect(view.project_id).toBe(project.id);
    expect(view.roles).toHaveLength(1);
    expect(entry(view, 'dev', 'tasks.cancel')).toMatchObject({
      value: 'allow',
      source: 'global',
      key: 'tasks.cancel',
    });
    expect(entry(view, 'dev', 'git.push_own')).toMatchObject({ value: 'deny', source: 'project', key: 'git.*' });
    expect(view.roles[0]!.changed).toBe(5); // tasks.cancel + git.clone/fetch/commit/push_own (push_other, force: deny)
    const changed = (await call('GET', '/permissions?project=demo&role=dev&changed=1', owner)).body;
    expect(changed.roles[0]!.entries.map((e) => e.capability).sort()).toEqual(
      ['git.clone', 'git.commit', 'git.fetch', 'git.push_own', 'tasks.cancel'].sort(),
    );
    // The other project sees only the global layer.
    expect(entry((await call('GET', '/permissions?project=other', owner)).body, 'dev', 'git.push_own').value).toBe(
      'allow',
    );
    // An unknown capability is refused with its path.
    const bad = await call('PATCH', '/config', owner, { permissions: { dev: { tasks: { fly: 'allow' } } } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('unknown capability tasks.fly');
  });

  it('runs and project controllers read their own project only', async () => {
    // memory.* only: `*: ask` would also cover projects.read_other and ask the owner instead (VM-899).
    await call('PATCH', '/projects/demo/config', owner, { permissions: { research: { memory: { '*': 'ask' } } } });
    const run = runToken(project, 'research');
    const own = await call('GET', '/permissions?role=research', run);
    expect(own.status).toBe(200);
    expect(own.body.project_id).toBe(project.id);
    expect(entry(own.body, 'research', 'memory.read')).toMatchObject({
      value: 'ask',
      source: 'project',
      key: 'memory.*',
    });
    expect((await call('GET', '/permissions?project=other', run)).status).toBe(403);
    expect((await call('GET', '/permissions?project=other', ctl)).status).toBe(403);
    expect((await call('GET', '/permissions', ctl)).body.project_id).toBe(project.id);
    expect((await call('GET', '/permissions?project=other', globalCtl)).status).toBe(200);
  });
});

describe('only the owner changes permissions (VM-864 safety rule)', () => {
  const widen = { permissions: { project_controller: { '*': 'allow' }, dev: { secrets: { read_value: 'allow' } } } };
  const until = new Date(Date.now() + 3_600_000).toISOString();

  it('controllers are refused on both layers, also with allow_all, allow_security_changes or danger mode on', async () => {
    const tries = async () => [
      await call('PATCH', '/projects/demo/config', ctl, widen),
      await call('PATCH', '/config', globalCtl, widen),
      await call('PATCH', '/projects/demo/config', globalCtl, widen),
      // Narrowing is refused too: the setting is the owner's either way.
      await call('PATCH', '/projects/demo/config', ctl, { permissions: { dev: { '*': 'deny' } } }),
    ];
    for (const res of await tries()) {
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error?.message).toMatch(/only the owner can change permissions/);
    }
    mdb.repos.config.put({
      controllers: {
        allow_all: true,
        allow_all_until: until,
        allow_security_changes: true,
        allow_security_changes_until: until,
        danger_mode: true,
        danger_mode_until: until,
      },
    } as never);
    // Config-write under the switches works for other keys (the switches are on) …
    expect(
      (await call('PATCH', '/projects/demo/config', ctl, { workflow: { mode: 'parallel', max_dev_runs: 2 } })).status,
    ).toBe(200);
    // … but never for permissions.
    for (const res of await tries()) expect(res.status, JSON.stringify(res.body)).toBe(403);
    const view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(view.roles.every((r) => r.changed === 0)).toBe(true);
  });

  it('runs cannot write config at all; the owner can', async () => {
    for (const mode of ['dev', 'test', 'merge', 'research', 'design', 'chat']) {
      const run = runToken(project, mode);
      expect((await call('PATCH', '/projects/demo/config', run, widen)).status, mode).toBe(403);
      expect((await call('PATCH', '/config', run, widen)).status, mode).toBe(403);
    }
    // A dangerous grant needs the owner's confirmation (VM-900).
    expect((await call('PATCH', '/projects/demo/config', owner, widen)).status).toBe(409);
    expect((await call('PATCH', '/projects/demo/config?confirm_danger=1', owner, widen)).status).toBe(200);
    const view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(entry(view, 'project_controller', 'tokens.manage')).toMatchObject({ value: 'allow', key: '*' });
    expect(entry(view, 'dev', 'secrets.read_value')).toMatchObject({ value: 'allow', source: 'project' });
  });
});

describe('switch sources (VM-1927)', () => {
  it('an entry names the danger switch that widens it, with its expiry; runs and allowed values get none', async () => {
    const plain = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(plain.roles.flatMap((r) => r.entries).some((e) => e.switch)).toBe(false);
    const until = new Date(Date.now() + 3_600_000).toISOString();
    mdb.repos.config.put({
      controllers: { allow_approvals: true, allow_approvals_until: until, danger_mode: true, danger_mode_until: until },
    } as never);
    const view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(entry(view, 'project_controller', 'inbox.approve').switch).toEqual({ name: 'allow_approvals', until });
    expect(entry(view, 'global_controller', 'inbox.approve').switch).toEqual({ name: 'allow_approvals', until });
    // Danger mode widens the global controller only, never tokens.
    expect(entry(view, 'global_controller', 'nodes.host_exec').switch).toEqual({ name: 'danger_mode', until });
    expect(entry(view, 'project_controller', 'nodes.host_exec').switch).toBeUndefined();
    expect(entry(view, 'global_controller', 'tokens.manage').switch).toBeUndefined();
    // The layers are unchanged; allowed values and run roles name no switch.
    expect(entry(view, 'global_controller', 'nodes.host_exec')).toMatchObject({ value: 'deny', source: 'default' });
    expect(entry(view, 'global_controller', 'tasks.cancel').switch).toBeUndefined();
    expect(entry(view, 'dev', 'inbox.approve').switch).toBeUndefined();
    // An expired switch widens nothing.
    mdb.repos.config.put({
      controllers: { allow_approvals: true, allow_approvals_until: new Date(Date.now() - 1000).toISOString() },
    } as never);
    const later = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(entry(later, 'project_controller', 'inbox.approve').switch).toBeUndefined();
  });
});
