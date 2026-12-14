// Inline owner checks follow permissions.<role> (task VM-917, follow-up of VM-898): the owner-only fields and the
// allow_all-opened checks inside handlers resolve their catalog capability — an explicit allow opens them for a run or
// controller, an explicit deny closes them (403 permission_denied, also under allow_all), no explicit value keeps
// today's rule (the shipped defaults).
import { syncPresetKeys } from '../src/auth/presets.js';
import type { PermissionRole, PermissionRoleDoc, Project } from '@vibem/shared';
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
let gctl: string;
let pctl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  gctl = tokens.create({ scope: 'controller:global' }).secret;
  pctl = tokens.create({ scope: `controller:${project.id}` }).secret;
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

type Res = { status: number; body: Record<string, unknown> & { error?: { message: string; details?: unknown } } };
async function call(method: string, url: string, bearer: string, payload?: object): Promise<Res> {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.body ? res.json() : {} };
}

async function setPermissions(role: PermissionRole, doc: PermissionRoleDoc | null) {
  const res = await call('PATCH', '/config?confirm_danger=1', owner, { permissions: { [role]: doc } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const denied = (res: Res, capability: string) => {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  expect(res.body.error?.details).toMatchObject({ reason: 'permission_denied', capability });
};

describe('inline owner checks follow permissions.<role> (VM-917)', () => {
  it('accounts.edit is owner-only: no layer opens an account’s credential or on/off switch (VM-1928)', async () => {
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'main', kind: 'subscription' });
    const off = () => call('PATCH', `/accounts/${acc.id}`, gctl, { enabled: false });
    const refused = await off();
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toContain('only the owner can change enabled');
    await setPermissions('global_controller', { accounts: { edit: 'allow' } });
    expect((await off()).status).toBe(403);
    await setPermissions('global_controller', { '*': 'allow' });
    expect((await off()).status).toBe(403);
    // Metadata stays the global controller's (the route itself is scope-only).
    expect((await call('PATCH', `/accounts/${acc.id}`, gctl, { label: 'Main' })).status).not.toBe(403);
  });

  it('nodes.update: the owner-only runtime switches of a node', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const allow = () => call('PATCH', `/nodes/${node.id}`, gctl, { settings: { 'runtime.allow_test_machines': true } });
    const refused = await allow();
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toContain('only the owner can change runtime.allow_test_machines');
    await setPermissions('global_controller', { nodes: { update: 'allow' } });
    const opened = await allow();
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    await setPermissions('global_controller', { nodes: { update: 'deny' } });
    denied(await allow(), 'nodes.update');
  });

  it('nodes.host_exec: deny closes root commands to the global controller; allow opens them to another role', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const root = (token: string) => call('POST', `/nodes/${node.id}/exec`, token, { command: 'id', as: 'host' });
    // Today: the global controller gets past the role check (the node is not connected: 409).
    expect((await root(gctl)).status).toBe(409);
    await setPermissions('global_controller', { nodes: { host_exec: 'deny' } });
    const refused = await root(gctl);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.details).toMatchObject({ capability: 'nodes.host_exec' });
    // Commands as the node's own user are not affected.
    expect((await call('POST', `/nodes/${node.id}/exec`, gctl, { command: 'id' })).status).toBe(409);
    // A project controller let onto the route by nodes.exec still needs nodes.host_exec for root.
    await setPermissions('project_controller', { nodes: { exec: 'allow' } });
    expect((await root(pctl)).status).toBe(403);
    await setPermissions('project_controller', { nodes: { exec: 'allow', host_exec: 'allow' } });
    expect((await root(pctl)).status).toBe(409);
  });

  it('repos.edit: binding a vault secret as a repo credential (allow_all-opened check)', async () => {
    const add = (name: string) =>
      call('POST', `/projects/${project.id}/repos`, pctl, {
        name,
        remote: 'https://git.example.com/a.git',
        credential: 'MISSING_SECRET',
      });
    const refused = await add('a');
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toContain('only the owner binds a vault secret');
    await setPermissions('project_controller', { repos: { edit: 'allow' } });
    // Past the owner check: the secret does not exist.
    const opened = await add('b');
    expect(opened.status, JSON.stringify(opened.body)).toBe(404);
    await setPermissions('project_controller', { repos: { edit: 'deny' } });
    denied(await add('c'), 'repos.edit');
  });

  it('projects.create: picking a project’s git provider (allow_all-opened check)', async () => {
    const create = (slug: string) => call('POST', '/projects', gctl, { name: slug, slug, git_provider: 'builtin' });
    const refused = await create('p1');
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toContain('only the owner picks the git provider');
    await setPermissions('global_controller', { projects: { create: 'allow' } });
    expect((await create('p2')).status).not.toBe(403);
    await setPermissions('global_controller', { projects: { create: 'deny' } });
    denied(await create('p3'), 'projects.create');
  });

  it('under allow_all an explicit deny still closes the check', async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    // The allow_all preset as POST /config/danger writes it (VM-1928): the marker and its permission keys.
    const on = { controllers: { allow_all: true, allow_all_until: until } };
    mdb.repos.config.put(syncPresetKeys({}, on, 'global', Date.now()) as never);
    const add = (name: string) =>
      call('POST', `/projects/${project.id}/repos`, pctl, {
        name,
        remote: `https://git.example.com/${name}.git`,
        mirrors: [],
      });
    // allow_all opens the owner-only mirrors to the project controller …
    const opened = await add('m1');
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    // … an explicit deny closes them again.
    await setPermissions('project_controller', { repos: { edit: 'deny' } });
    denied(await add('m2'), 'repos.edit');
  });
});
