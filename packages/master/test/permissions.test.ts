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

describe('GET /permissions: danger switches that widen a controller (VM-1927)', () => {
  const soon = () => new Date(Date.now() + 3_600_000).toISOString();

  it('no switch on: no entry names one', async () => {
    const view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(view.roles.flatMap((r) => r.entries).some((e) => e.widened_by)).toBe(false);
  });

  it('allow_approvals and allow_security_changes open their capabilities with layer and until', async () => {
    const until = soon();
    mdb.repos.config.put({
      controllers: { allow_approvals: true, allow_approvals_until: until },
    } as never);
    // The project layer turns allow_security_changes on for its project controller only (no expiry).
    mdb.repos.projects.update(project.id, {
      config_overrides: { controllers: { allow_security_changes: true } },
    } as never);
    const view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(entry(view, 'project_controller', 'inbox.approve')).toMatchObject({
      value: 'deny',
      source: 'default',
      widened_by: { switch: 'allow_approvals', layer: 'global', until },
    });
    expect(entry(view, 'global_controller', 'safety.gate_approve').widened_by).toMatchObject({
      switch: 'allow_approvals',
    });
    expect(entry(view, 'project_controller', 'config.write_security').widened_by).toEqual({
      switch: 'allow_security_changes',
      layer: 'project',
      until: null,
    });
    // The global controller has config.write_security by default: nothing to widen; the project's switch is not its.
    expect(entry(view, 'global_controller', 'config.write_security').widened_by).toBeUndefined();
    expect(entry(view, 'global_controller', 'safety.gates_edit').widened_by).toBeUndefined();
    // Runs never get a switch.
    expect(entry(view, 'dev', 'inbox.approve').widened_by).toBeUndefined();
    // The other project has no project switch.
    const other = (await call('GET', '/permissions?project=other', owner)).body;
    expect(entry(other, 'project_controller', 'config.write_security').widened_by).toBeUndefined();
  });

  it('an expired switch widens nothing; an explicit layer value wins over a switch', async () => {
    mdb.repos.config.put({
      controllers: { allow_approvals: true, allow_approvals_until: new Date(Date.now() - 1000).toISOString() },
    } as never);
    let view = (await call('GET', '/permissions', owner)).body;
    expect(entry(view, 'global_controller', 'inbox.approve').widened_by).toBeUndefined();
    mdb.repos.config.put({
      controllers: { allow_approvals: true, allow_approvals_until: soon() },
      permissions: { global_controller: { inbox: { approve: 'deny' } } },
    } as never);
    view = (await call('GET', '/permissions', owner)).body;
    expect(entry(view, 'global_controller', 'inbox.approve')).toMatchObject({ source: 'global', value: 'deny' });
    expect(entry(view, 'global_controller', 'inbox.approve').widened_by).toBeUndefined();
    expect(entry(view, 'project_controller', 'inbox.approve').widened_by?.switch).toBe('allow_approvals');
  });

  it('allow_all opens owner-only routes off its never-list; danger mode more, for the global controller only', async () => {
    const until = soon();
    mdb.repos.config.put({ controllers: { allow_all: true, allow_all_until: until } } as never);
    let view = (await call('GET', '/permissions?project=demo', owner)).body;
    const g = (cap: string) => entry(view, 'global_controller', cap).widened_by?.switch;
    const p = (cap: string) => entry(view, 'project_controller', cap).widened_by?.switch;
    expect(g('config.write_security')).toBeUndefined(); // already allowed
    expect(p('config.write_security')).toBe('allow_all');
    // An owner-only route of the capability (pushRepoMirror) the switch lets through.
    expect(g('git.push_other')).toBe('allow_all');
    expect(p('projects.delete_own')).toBe('allow_all');
    // Never opened: API tokens, secrets, accounts, approvals, the switches themselves.
    for (const cap of ['tokens.manage', 'secrets.write', 'accounts.edit', 'inbox.approve', 'safety.danger_switches']) {
      expect(g(cap), cap).toBeUndefined();
    }
    // A project controller gets project routes only, never global ones.
    expect(p('projects.create')).toBeUndefined();
    expect(p('config.write_global')).toBeUndefined();

    mdb.repos.config.put({
      controllers: { allow_all: true, allow_all_until: until, danger_mode: true, danger_mode_until: until },
    } as never);
    view = (await call('GET', '/permissions?project=demo', owner)).body;
    expect(g('git.push_other')).toBe('allow_all'); // the narrower switch is named first
    expect(g('secrets.write')).toBe('danger_mode');
    expect(entry(view, 'global_controller', 'secrets.write').widened_by).toEqual({
      switch: 'danger_mode',
      layer: 'global',
      until,
    });
    expect(g('tokens.manage')).toBeUndefined();
    expect(g('safety.danger_switches')).toBeUndefined();
    expect(p('secrets.write')).toBeUndefined();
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
