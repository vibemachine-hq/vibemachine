// Dangerous grants, audit, expiry and the per-run snapshot (task VM-900, part of VM-864): a permissions change that
// newly allows a dangerous capability needs the owner's confirmation and is audited (who, when, what); a grant can
// expire (it stops counting at once, the sweep removes it); a run's permissions are those fixed at its start, shown by
// GET /permissions?run=.
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { PermissionService } from '../src/auth/permissions.js';
import { TokenService } from '../src/auth/tokens.js';
import { ConfigService } from '../src/config/index.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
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

function newRun(mode = 'dev'): { id: string; token: string } {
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

const events = (type: string) => mdb.repos.events.list({ type });

describe('dangerous grants', () => {
  it('need the owner’s confirmation with a warning; then they are audited with who and what', async () => {
    const patch = { permissions: { global_controller: { nodes: { host_exec: 'allow' } } } };
    const refused = await call('PATCH', '/config', owner, patch);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.message).toMatch(/dangerous/);
    expect(refused.body.error?.details).toMatchObject({
      reason: 'dangerous_grant',
      grants: [{ role: 'global_controller', capability: 'nodes.host_exec', from: 'deny' }],
    });
    expect((refused.body.error?.details as { warning: string }).warning).toMatch(/act as you would/);
    // Nothing was stored.
    expect((mdb.repos.config.get()?.data as { permissions?: unknown } | undefined)?.permissions).toBeUndefined();

    const ok = await call('PATCH', '/config?confirm_danger=1', owner, patch);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const audit = events('permissions.changed').at(-1)!;
    expect(audit).toMatchObject({ actor: 'owner' });
    expect(audit.summary).toMatch(/DANGEROUS/);
    expect(audit.data).toMatchObject({
      layer: 'global',
      danger: true,
      changes: [{ role: 'global_controller', key: 'nodes.host_exec', from: null, to: 'allow' }],
    });
  });

  it('the full preset is dangerous; ordinary grants and narrowing need no confirmation but are audited', async () => {
    const full = await call('PATCH', `/projects/${project.id}/config`, owner, {
      permissions: { dev: { '*': 'allow' } },
    });
    expect(full.status).toBe(409);
    expect((full.body.error?.details as { grants: unknown[] }).grants.length).toBeGreaterThan(5);
    const note = await call('PATCH', `/projects/${project.id}/config`, owner, {
      permissions: { dev: { tasks: { note: 'allow' }, git: { push_own: 'deny' } } },
    });
    expect(note.status, JSON.stringify(note.body)).toBe(200);
    const audit = events('permissions.changed').at(-1)!;
    expect(audit).toMatchObject({ project_id: project.id, actor: 'owner' });
    expect(audit.data).toMatchObject({ layer: 'project', danger: false });
  });
});

describe('expiry', () => {
  it('a grant stops counting at its expiry; the sweep removes it, audited; extending it is owner-only', async () => {
    const run = newRun();
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const set = await call('PATCH', '/config', owner, {
      permissions: { dev: { runs: { inspect: 'allow' } } },
      permissions_until: { dev: { 'runs.inspect': soon } },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    // `/projects/:id/next-mode` needs runs.inspect (`/jobs` moved to runs.read, VM-1773).
    expect((await call('GET', `/projects/${project.id}/next-mode`, run.token)).status).toBe(200);
    const view = await call('GET', '/permissions?role=dev', owner);
    const roles = view.body.roles as { entries: { capability: string; until?: string }[] }[];
    expect(roles[0]!.entries.find((e) => e.capability === 'runs.inspect')).toMatchObject({ until: soon });

    // Passed: it no longer counts, even before the sweep ran.
    const past = new Date(Date.now() - 1000).toISOString();
    expect(
      (await call('PATCH', '/config', owner, { permissions_until: { dev: { 'runs.inspect': past } } })).status,
    ).toBe(200);
    expect((await call('GET', `/projects/${project.id}/next-mode`, run.token)).status).toBe(403);
    const config = new ConfigService({ db: mdb, events: new EventBus({ repos: mdb.repos }) });
    expect(config.revertExpiredPermissions()).toBe(1);
    const data = mdb.repos.config.get()!.data as { permissions?: unknown; permissions_until?: unknown };
    expect(data.permissions).toBeUndefined();
    expect(data.permissions_until).toBeUndefined();
    expect(events('permissions.expired').at(-1)).toMatchObject({
      actor: 'system',
      data: { keys: ['dev.runs.inspect'] },
    });

    // Controllers cannot touch expiries (strict owner key).
    const gctl = tokens.create({ scope: 'controller:global' }).secret;
    const res = await call('PATCH', '/config', gctl, { permissions_until: { dev: { 'runs.inspect': soon } } });
    expect(res.status).toBe(403);
    // A malformed key is refused.
    const bad = await call('PATCH', '/config', owner, { permissions_until: { dev: { 'runs.fly': soon } } });
    expect(bad.status).toBe(400);
  });
});

describe('a run’s permissions are fixed at its start', () => {
  it('enforcement and GET /permissions?run= use the snapshot; new runs get the new setting', async () => {
    await call('PATCH', '/config', owner, { permissions: { dev: { memory: { read: 'deny' } } } });
    const old = newRun();
    const service = new PermissionService(mdb.repos);
    mdb.repos.runs.update(old.id, { stamps: { permissions: service.snapshotFor(old.id, new Date().toISOString())! } });
    await call('PATCH', '/config', owner, { permissions: { dev: { memory: { read: 'allow' } } } });
    const fresh = newRun();

    expect((await call('GET', `/projects/${project.id}/memory`, old.token)).status).toBe(403);
    expect((await call('GET', `/projects/${project.id}/memory`, fresh.token)).status).toBe(200);

    const view = await call('GET', `/permissions?run=${old.id}`, owner);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({ run_id: old.id, project_id: project.id });
    expect(view.body.fixed_at).toBeTypeOf('string');
    const roles = view.body.roles as { role: string; entries: { capability: string; value: string }[] }[];
    expect(roles.map((r) => r.role)).toEqual(['dev']);
    expect(roles[0]!.entries.find((e) => e.capability === 'memory.read')?.value).toBe('deny');
    // A run without a snapshot is shown live.
    const live = await call('GET', `/permissions?run=${fresh.id}`, fresh.token);
    expect(live.body.fixed_at).toBeUndefined();
    // The run page reads its own run's stamp.
    const shown = await call('GET', `/runs/${old.id}`, old.token);
    expect((shown.body.stamps as { permissions?: { role: string } }).permissions?.role).toBe('dev');
  });
});
