// Danger mode A2 (task VM-472): while `controllers.danger_mode` is on, the global controller's grant passes owner-only
// routes like the owner — except sign-in/sessions, API tokens, secret values and the danger switches — and every call
// it makes (each write, each owner-only read, failed ones too) is audited as `controller.danger` with `danger: true`.
import type { ActivityEvent, Project } from '@vibem/shared';
import { mcpTools } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { DANGER_CALL_EVENT } from '../src/auth/allow-all.js';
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
let globalCtl: string;
let project: Project;
let nowMs: number;

beforeEach(async () => {
  nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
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

const dangerOn = (minutes = 60) =>
  call('POST', '/config/danger', {
    switch: 'danger_mode',
    on: true,
    password: PASSWORD,
    revert_after_minutes: minutes,
  });
const allowAllOn = () =>
  call('POST', '/config/danger', { switch: 'allow_all', on: true, password: PASSWORD, revert_after_minutes: 60 });
const audits = () => mdb.repos.events.list({ type: DANGER_CALL_EVENT } as never) as unknown as ActivityEvent[];

describe('danger mode: owner-equivalent global controller (VM-472)', () => {
  it('opens owner-only routes that allow_all never opens; only for the global controller, only while on', async () => {
    // Owner-only and on the allow_all never-list: terminals, provisioning approvals.
    expect((await call('GET', '/terminals', undefined, globalCtl)).status).toBe(403);
    expect((await allowAllOn()).status).toBe(200);
    expect((await call('GET', '/terminals', undefined, globalCtl)).status).toBe(403);
    expect((await call('POST', '/provisions/01M8WHATK07MTS7FWZH39G4K0X/approve', {}, globalCtl)).status).toBe(403);

    expect((await dangerOn()).status).toBe(200);
    expect((await call('GET', '/terminals', undefined, globalCtl)).status).toBe(200);
    // Passes the scope guard like the owner: the missing provision is a 404, not a 403.
    expect((await call('POST', '/provisions/01M8WHATK07MTS7FWZH39G4K0X/approve', {}, globalCtl)).status).toBe(404);
    // A project controller gets nothing from it.
    expect((await call('GET', '/terminals', undefined, ctl)).status).toBe(403);

    nowMs += 61 * 60_000;
    expect((await call('GET', '/terminals', undefined, globalCtl)).status).toBe(403);
  });

  it("never opens what stays the owner's: sign-in/sessions, API tokens, secret values, the danger switches", async () => {
    await dangerOn();
    expect((await call('GET', '/auth/sessions', undefined, globalCtl)).status).toBe(403);
    expect((await call('GET', '/tokens', undefined, globalCtl)).status).toBe(403);
    expect((await call('POST', '/tokens', { scope: 'owner' }, globalCtl)).status).toBe(403);
    expect((await call('GET', '/inbox/01M8WHATK07MTS7FWZH39G4K0X/secret', undefined, globalCtl)).status).toBe(403);
    expect((await call('POST', '/config/danger', { switch: 'danger_mode', on: false }, globalCtl)).status).toBe(403);
    expect(
      (await call('POST', '/config/danger', { switch: 'allow_approvals', on: true, password: PASSWORD }, globalCtl))
        .status,
    ).toBe(403);
    // Nor through a config patch.
    expect(
      (
        await call(
          'PATCH',
          '/config',
          { permissions_presets: { allow_approvals: '2099-01-01T00:00:00.000Z' } },
          globalCtl,
        )
      ).status,
    ).toBe(403);
    expect((await call('PATCH', '/config', { controllers: { danger_mode: false } }, globalCtl)).status).toBe(403);
    // The danger session's own workspace (VM-548): the owner sets it with a plain patch, the controller never.
    const workspace = { danger_repos: ['vibe-machine'], danger_companion_remote: 'https://git.example.com/o/c.git' };
    expect((await call('PATCH', '/config', { controllers: workspace }, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/config', { controllers: workspace })).status).toBe(200);
    expect(
      (
        await call('PATCH', '/config', {
          controllers: { danger_companion_remote: 'https://u:p@git.example.com/c.git' },
        })
      ).status,
    ).toBe(400);
    // Secrets stay write-only: the list has names only, never values.
    expect((await call('POST', '/secrets', { name: 'DEPLOY_KEY', value: 'v-123' })).status).toBe(201);
    const list = await call('GET', '/secrets', undefined, globalCtl);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain('v-123');
    // The whole vault never leaves or enters through a controller (VM-1481).
    const passphrase = 'correct horse battery';
    expect((await call('POST', '/secrets/export', { passphrase }, globalCtl)).status).toBe(403);
    const file = (await call('POST', '/secrets/export', { passphrase })).body.file;
    expect((await call('POST', '/secrets/import', { file, passphrase, dry_run: true }, globalCtl)).status).toBe(403);
  });

  it('audits every write and every owner-only call with danger: true, failed ones too; plain reads are not', async () => {
    // Before the mode nothing is audited this way.
    await call('PATCH', '/config', { workflow: { mode: 'parallel', max_dev_runs: 2 } }, globalCtl);
    expect(audits()).toEqual([]);
    await dangerOn();
    expect((await call('GET', '/projects', undefined, globalCtl)).status).toBe(200);
    expect(audits()).toEqual([]);
    expect((await call('GET', '/terminals', undefined, globalCtl)).status).toBe(200);
    expect(
      (await call('PATCH', '/config', { workflow: { mode: 'parallel', max_dev_runs: 2 } }, globalCtl)).status,
    ).toBe(200);
    expect((await call('POST', '/provisions/01M8WHATK07MTS7FWZH39G4K0X/approve', {}, globalCtl)).status).toBe(404);
    // Refused calls never reach the handler: not audited as calls made with the grant.
    expect((await call('GET', '/tokens', undefined, globalCtl)).status).toBe(403);
    // The owner's own calls are not danger calls.
    await call('PATCH', '/config', { workflow: { mode: 'parallel', max_dev_runs: 3 } });
    // Oldest first (the list is newest first).
    const events = audits().reverse();
    expect(events.map((e) => [e.data, e.actor])).toEqual([
      [
        expect.objectContaining({
          danger: true,
          operation: 'listTerminals',
          method: 'GET',
          path: '/api/v1/terminals',
          owner_only: true,
          status: 200,
        }),
        'controller:global',
      ],
      [
        expect.objectContaining({ danger: true, operation: 'patchConfig', owner_only: false, status: 200 }),
        'controller:global',
      ],
      [expect.objectContaining({ danger: true, operation: 'approveProvision', status: 404 }), 'controller:global'],
    ]);
    expect(events[0]?.summary).toMatch(/\(Controller under danger mode\)$/);
    expect(events[2]?.summary).toMatch(/failed/);
    // Under danger mode the allow_all trail is not written twice.
    expect(mdb.repos.events.list({ type: 'controller.allow_all' } as never)).toEqual([]);
  });
});

describe("danger mode start/end reach the global controller's session (VM-473)", () => {
  it('danger.started and danger.ended (off and expiry) ask the run service to end a session with the wrong rights', async () => {
    const internal = mdb.repos.projects.create({
      slug: 'global-controller',
      name: 'Global controller',
      internal: true,
    } as never);
    const runs = app.runs!;
    const spy = vi.spyOn(runs, 'dangerChanged').mockResolvedValue(null);
    await dangerOn();
    await call('POST', '/config/danger', { switch: 'danger_mode', on: false });
    expect(spy.mock.calls.map(([p]) => p.id)).toEqual([internal.id, internal.id]);
  });
});

describe('vibem MCP tool list under danger mode (VM-472)', () => {
  it('lists the owner-only tools for the global controller, never the danger never-list, never others', () => {
    const names = (filter: Parameters<typeof mcpTools>[0]) => new Set(mcpTools(filter).map((t) => t.name));
    const off = names({ caller: 'global_controller' });
    const on = names({ caller: 'global_controller', dangerMode: true });
    expect(off.has('list_terminals')).toBe(false);
    expect(on.has('list_terminals')).toBe(true);
    expect(on.has('approve_provision')).toBe(true);
    for (const never of ['list_tokens', 'get_auth_sessions', 'get_inbox_secret', 'set_danger_switch']) {
      expect(on.has(never), never).toBe(false);
    }
    expect(names({ caller: 'controller', dangerMode: true }).has('list_terminals')).toBe(false);
    expect(names({ caller: 'run', dangerMode: true }).has('list_terminals')).toBe(false);
  });
});
