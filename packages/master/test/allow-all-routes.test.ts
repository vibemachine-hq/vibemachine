// controllers.allow_all for owner-only routes and actions (task VM-290, part B of VM-264): while the switch is on a
// controller passes owner-only routes (a project controller only for its own project) and the opened inline owner
// checks; the never-list stays 403; run tokens never; destructive calls keep the confirmation unless allow_approvals
// is on too; every such call is audited as `controller.allow_all`.
import type { Project } from '@vibem/shared';
import { createClient, mcpTools } from '@vibem/shared';
import { mcpHandlerFor } from '../../cli/src/mcp.js';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ALLOW_ALL_EVENT } from '../src/auth/allow-all.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};
const PASSWORD = 'owner-password-1';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let otherCtl: string;
let globalCtl: string;
let runSecret: string;
let project: Project;
let nowMs: number;
let git: FakeGitProvider;

beforeEach(async () => {
  nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: (git = new FakeGitProvider()),
    now: () => nowMs,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call(method: 'GET' | 'PATCH' | 'POST' | 'DELETE', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

const turn = (sw: 'allow_all' | 'allow_approvals', on: boolean, minutes = 60) =>
  call('POST', '/config/danger', {
    switch: sw,
    on,
    ...(on ? { password: PASSWORD, revert_after_minutes: minutes } : {}),
  });

// An owner-only call on a project (VM-991: environments, the earlier example, are gone): save it as a template.
const tpl = (name: string) => ({ name });
const audits = () => mdb.repos.events.list({ type: ALLOW_ALL_EVENT });

describe('allow_all for owner-only routes (VM-290)', () => {
  it('off or expired: owner-only routes are 403 for controllers; on: open, audited with the switch named', async () => {
    expect((await call('POST', '/projects/shop/template', tpl('stage'), ctl)).status).toBe(403);
    expect((await call('GET', '/known-hosts', undefined, globalCtl)).status).toBe(403);

    expect((await turn('allow_all', true)).status).toBe(200);
    const created = await call('POST', '/projects/shop/template', tpl('stage'), ctl);
    expect(created.status).toBe(201);
    expect((await call('GET', '/known-hosts', undefined, globalCtl)).status).toBe(200);
    const events = audits();
    expect(events.map((e) => e.actor)).toEqual(
      expect.arrayContaining([`controller:${project.id}`, 'controller:global']),
    );
    for (const e of events) {
      expect(e.summary).toMatch(/\(controller under allow_all\)$/);
      expect(e.data).toMatchObject({ switch: 'allow_all' });
    }
    expect(events.find((e) => e.actor === `controller:${project.id}`)?.data).toMatchObject({
      operation: 'saveProjectTemplate',
      target_project: project.id,
    });

    // Expired: closed again.
    nowMs += 61 * 60_000;
    expect((await call('POST', '/projects/shop/template', tpl('prod'), ctl)).status).toBe(403);
    expect((await call('GET', '/known-hosts', undefined, globalCtl)).status).toBe(403);
  });

  it('a project controller stays confined: only owner-only calls on its own project', async () => {
    await turn('allow_all', true);
    // Another project's controller, and a call that targets no project.
    expect((await call('POST', '/projects/shop/template', tpl('stage'), otherCtl)).status).toBe(403);
    expect((await call('GET', '/known-hosts', undefined, ctl)).status).toBe(403);
  });

  it('the never-list stays 403 with the switch on: tokens, secrets, accounts, terminals, the switches, provisioning', async () => {
    await turn('allow_all', true);
    for (const url of ['/tokens', '/secrets', '/terminals', '/provisions', '/auth/sessions']) {
      const res = await call('GET', url, undefined, globalCtl);
      expect(res.status, url).toBe(403);
    }
    expect((await call('POST', '/config/danger', { switch: 'allow_all', on: false }, globalCtl)).status).toBe(403);
    expect(audits()).toEqual([]);
  });

  it('run tokens never get it', async () => {
    await turn('allow_all', true);
    expect((await call('POST', '/projects/shop/template', tpl('stage'), runSecret)).status).toBe(403);
    expect((await call('GET', '/known-hosts', undefined, runSecret)).status).toBe(403);
  });

  it('destructive calls keep the owner confirmation unless allow_approvals is on too', async () => {
    const mcp = (name: string) => ({ name, transport: 'stdio', command: 'probe-mcp', providers: ['claude'] });
    await turn('allow_all', true);
    const asked = await call('POST', '/mcp', mcp('probe'), globalCtl);
    expect(asked.status).toBe(409);
    expect(asked.body.error).toMatchObject({ code: 'confirmation_required' });
    await turn('allow_approvals', true);
    expect((await call('POST', '/mcp', mcp('probe'), globalCtl)).status).toBe(200);
    // allow_approvals alone does not skip it.
    await turn('allow_all', false);
    expect((await call('POST', '/mcp', mcp('probe2'), globalCtl)).status).toBe(409);
  });
});

describe('allow_all for inline owner checks (VM-290)', () => {
  it('repo add with a provider remote: 403 for a controller with the switch off, owner-like with it on', async () => {
    await git.createRepo({ name: 'lib' });
    const repo = { name: 'lib', role: 'code', remote: `fake:${git.owner}/lib` };
    const off = await call('POST', '/projects/shop/repos', repo, ctl);
    expect(off.status).toBe(403);
    expect(JSON.stringify(off.body)).toMatch(/only the owner adds a repo hosted on the git provider/);

    await turn('allow_all', true);
    const on = await call('POST', '/projects/shop/repos', repo, ctl);
    expect(on.status).toBe(201);
    expect(on.body).toMatchObject({ name: 'lib', provider_access: true });
    expect(audits().some((e) => e.summary.startsWith('repo added'))).toBe(true);
    // Run tokens still cannot.
    expect((await call('POST', '/projects/shop/repos', { ...repo, name: 'lib2' }, runSecret)).status).toBe(403);
  });

  it('global schedules and starting a run anyway (force) open to controllers under the switch', async () => {
    const schedule = { name: 'ping', cron: '0 9 * * *', action: { kind: 'event' } };
    expect((await call('POST', '/schedules', schedule, globalCtl)).status).toBe(403);
    await turn('allow_all', true);
    expect((await call('POST', '/schedules', schedule, globalCtl)).status).toBe(201);
    // A project controller never adds global schedules (confinement).
    expect((await call('POST', '/schedules', { ...schedule, name: 'ping2' }, ctl)).status).toBe(403);
    await turn('allow_all', false);
    const forced = await call('POST', '/projects/shop/runs', { mode: 'dev', force: true }, ctl);
    expect(forced.status).toBe(403);
    expect(JSON.stringify(forced.body)).toMatch(/only the owner starts a run anyway/);
    // With the switch on the owner check passes (the start may still fail later: no node here).
    await turn('allow_all', true);
    const trusted = await call('POST', '/projects/shop/runs', { mode: 'dev', force: true }, ctl);
    expect(JSON.stringify(trusted.body)).not.toMatch(/only the owner starts a run anyway/);
  });
});

describe('vibem MCP tool list under allow_all (VM-290)', () => {
  it('lists the opened owner-only tools for controllers, never the never-list', () => {
    const names = (allowAll: boolean) =>
      new Set(mcpTools({ caller: 'global_controller', ...(allowAll ? { allowAll } : {}) }).map((t) => t.name));
    const off = names(false);
    const on = names(true);
    expect(off.has('list_known_hosts')).toBe(false);
    expect(on.has('list_known_hosts')).toBe(true);
    expect(on.has('save_project_template')).toBe(true);
    for (const never of ['list_tokens', 'list_secrets', 'open_terminal', 'set_danger_switch', 'create_provision']) {
      expect(on.has(never), never).toBe(false);
    }
    // Runs never.
    expect(new Set(mcpTools({ caller: 'run', allowAll: true }).map((t) => t.name)).has('list_known_hosts')).toBe(false);
  });
});

describe('stdio vibem-mcp under allow_all (VM-812)', () => {
  /** The stdio handler of a session holding `token`, talking to this master. */
  const stdioTools = async (token: string) => {
    const client = createClient({
      baseUrl: 'http://master.test',
      token,
      fetch: async (url, init) => {
        const res = await app.inject({
          method: init.method as 'GET',
          url: new URL(url).pathname + new URL(url).search,
          headers: init.headers,
          ...(init.body !== undefined ? { payload: init.body } : {}),
        });
        return { status: res.statusCode, ok: res.statusCode < 400, statusText: '', text: async () => res.body };
      },
    });
    const h = mcpHandlerFor(client as never, {});
    return new Set((await h.tools()).map((t) => t.name));
  };
  const me = async (token: string) => (await call('GET', '/auth/me', undefined, token)).body;

  it('GET /auth/me says what the switches open; the stdio list follows it like the HTTP endpoint', async () => {
    expect((await me(globalCtl)).opens).toEqual({ allow_all: false, danger_mode: false });
    expect((await me(owner)).opens).toBeUndefined();
    expect((await me(runSecret)).opens).toBeUndefined();
    const off = await stdioTools(globalCtl);
    expect(off.has('list_known_hosts')).toBe(false);
    expect(off.has('create_task')).toBe(true);

    await turn('allow_all', true);
    expect((await me(ctl)).opens).toEqual({ allow_all: true, danger_mode: false });
    const on = await stdioTools(globalCtl);
    expect(on.has('list_known_hosts')).toBe(true);
    expect(on.has('save_project_template')).toBe(true);
    for (const never of ['list_tokens', 'list_secrets', 'set_danger_switch']) expect(on.has(never), never).toBe(false);
    // The HTTP endpoint lists the same opened tools.
    const http = await app.inject({
      method: 'POST',
      url: '/api/v1/vibem-mcp',
      headers: { authorization: `Bearer ${globalCtl}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const httpNames = new Set(
      (http.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
    );
    expect([...on].filter((n) => !httpNames.has(n))).toEqual([]);
    // Run tokens never get them.
    expect((await stdioTools(runSecret)).has('list_known_hosts')).toBe(false);
  });
});
