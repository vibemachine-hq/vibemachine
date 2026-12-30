// Danger switches (decision 51, task 319): owner-only toggles that let controllers answer approvals / change the
// security keys; on only with the owner password, auto-revert, audited, visible as banner state.
import type { ActivityEvent, DangerState, InboxItem, Project, SECURITY_CONFIG_PATHS } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConfigService } from '../src/config/index.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { EventBus } from '../src/events/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};
const PASSWORD = 'owner-password-1';
const FUTURE = '2099-01-01T00:00:00.000Z';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let globalCtl: string;
let runSecret: string;
let project: Project;
let nowMs: number;

beforeEach(async () => {
  nowMs = Date.parse('2026-11-26T12:00:00.000Z');
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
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
    git: new FakeGitProvider(),
    now: () => nowMs,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'PATCH' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

const danger = (body: object, bearer = owner) => call<DangerState>('POST', '/config/danger', body, bearer);

const approval = async () =>
  (
    await call<InboxItem>(
      'POST',
      '/inbox',
      {
        type: 'approval',
        gate: 'publish',
        title: 'Deploy v1.2',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      },
      runSecret,
    )
  ).body;

/** A valid value per security key (changes the default). */
const SECURITY_PATCH: Record<(typeof SECURITY_CONFIG_PATHS)[number], object> = {
  gates: { gates: ['deploy'] },
  gate_hooks: { gate_hooks: { deploy: { webhook: 'http://127.0.0.1:3109/hook' } } },
  // Retired (VM-1732): migrated into tools.agent_policy, still owner-only; another value than the next row's.
  'packages.agent_policy': { packages: { agent_policy: 'ask' } },
  'tools.agent_policy': { tools: { agent_policy: 'allow' } },
  network: { network: { dev: { policy: 'none' } } },
  runtime: { runtime: { dev: 'host' } },
  run_as: { run_as: { dev: 'root' } },
  host_setup: { host_setup: 'apt-get install -y jq' },
  docker_in_run: { docker_in_run: { enabled: true } },
  notifications: { notifications: { ui_url: 'https://attacker.example.com' } },
  'terminal.network': { terminal: { network: 'project' } },
  'inbox.confirmation_minutes': { inbox: { confirmation_minutes: 1440 } },
};

/** Security keys the global controller still cannot change on the global layer without a switch (VM-346). */
const GLOBAL_KEPT = ['gates', 'gate_hooks', 'notifications', 'inbox.confirmation_minutes'] as const;

describe('danger switches (task 319)', () => {
  it('off by default: controllers get 403 for approvals and every security key', async () => {
    expect((await call<DangerState>('GET', '/config/danger')).body.active).toEqual([]);
    const item = await approval();
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
    for (const [key, patch] of Object.entries(SECURITY_PATCH)) {
      const res = await call('PATCH', '/projects/shop/config', patch, ctl);
      expect([key, res.status]).toEqual([key, 403]);
    }
    // The global controller's standing rights on the global layer (VM-346) leave it the approval keys only.
    for (const key of GLOBAL_KEPT) {
      expect([key, (await call('PATCH', '/config', SECURITY_PATCH[key], globalCtl)).status]).toEqual([key, 403]);
    }
  });

  it('allow_approvals: password required; then the controller answers; audited; banner state', async () => {
    expect((await danger({ switch: 'allow_approvals', on: true })).status).toBe(400);
    expect((await danger({ switch: 'allow_approvals', on: true, password: 'wrong' })).status).toBe(401);
    const on = await danger({ switch: 'allow_approvals', on: true, password: PASSWORD, project: 'shop' });
    expect(on.status).toBe(200);
    expect(on.body.active).toEqual([
      expect.objectContaining({
        switch: 'allow_approvals',
        layer: 'project',
        project_id: project.id,
        until: '2026-11-26T13:00:00.000Z',
        banner: 'Controllers can approve gated actions (Shop)',
      }),
    ]);
    expect(on.body.warning).toMatch(/prompt-injected/);
    const item = await approval();
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(200);
    // Runs never answer approvals, switch or not.
    const other = await approval();
    expect((await call('POST', `/inbox/${other.id}/answer`, { option: 'approve' }, runSecret)).status).toBe(403);
    const activity = await call<{ items: ActivityEvent[] }>('GET', '/activity?limit=50');
    expect(JSON.stringify(activity.body)).toContain('DANGER ON (project Shop)');
  });

  it('allow_security_changes opens every security key to controllers of that layer only', async () => {
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD, project: 'shop' });
    for (const [key, patch] of Object.entries(SECURITY_PATCH)) {
      // The approval links' address is the whole master's (VM-2840): open to the preset, refused for a project.
      const status = key === 'notifications' ? 400 : 200;
      expect([key, (await call('PATCH', '/projects/shop/config', patch, ctl)).status]).toEqual([key, status]);
    }
    // The project switch does not open the global layer.
    for (const key of GLOBAL_KEPT) {
      expect([key, (await call('PATCH', '/config', SECURITY_PATCH[key], globalCtl)).status]).toEqual([key, 403]);
    }
  });

  it('auto-reverts after the timer (lazy check and sweep); null = the longest window, 7 days (VM-1928)', async () => {
    await danger({ switch: 'allow_approvals', on: true, password: PASSWORD, revert_after_minutes: 5 });
    nowMs += 6 * 60_000;
    expect((await call<DangerState>('GET', '/config/danger')).body.active).toEqual([]);
    const item = await approval();
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
    // A switch past its time is still stored until the sweep turns it off (audited as auto-reverted).
    const stored = await call<{ data: { permissions_presets?: object } }>('GET', '/config');
    expect(stored.body.data.permissions_presets).toMatchObject({ allow_approvals: expect.any(String) });

    // A preset is always time-boxed: "until turned off" lasts at most 7 days.
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD, revert_after_minutes: null });
    const week = new Date(nowMs + 7 * 24 * 60 * 60_000).toISOString();
    nowMs += 6 * 24 * 60 * 60_000;
    expect((await call<DangerState>('GET', '/config/danger')).body.active).toEqual([
      expect.objectContaining({ switch: 'allow_security_changes', layer: 'global', until: week }),
    ]);
    expect((await danger({ switch: 'allow_security_changes', on: false })).body.active).toEqual([]);
  });

  it('only the owner changes the switches: never controllers or runs, not even with the switch on', async () => {
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD });
    expect((await danger({ switch: 'allow_approvals', on: false }, globalCtl)).status).toBe(403);
    expect((await danger({ switch: 'allow_approvals', on: false }, runSecret)).status).toBe(403);
    expect(
      (await call('PATCH', '/config', { permissions_presets: { allow_approvals: FUTURE } }, globalCtl)).status,
    ).toBe(403);
    expect(
      (await call('PATCH', '/projects/shop/config', { permissions_presets: { allow_security_changes: FUTURE } }, ctl))
        .status,
    ).toBe(403);
    // A plain owner patch may turn a switch off, never on (that needs the password).
    expect((await call('PATCH', '/config', { permissions_presets: { allow_approvals: FUTURE } })).status).toBe(403);
    expect(
      (
        await call('PATCH', '/config', {
          permissions_presets: { allow_security_changes: null },
        })
      ).status,
    ).toBe(200);
    expect((await call<DangerState>('GET', '/config/danger')).body.active).toEqual([]);
  });

  it("host_root_setup is the owner's alone: never controllers or runs, not even with the switch on (VM-35)", async () => {
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD });
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD, project: 'shop' });
    const patch = { host_root_setup: 'apt-get install -y jq' };
    expect((await call('PATCH', '/projects/shop/config', patch, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', patch, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', patch, runSecret)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', patch)).status).toBe(200);
    // Clearing it is the owner's too.
    expect((await call('PATCH', '/projects/shop/config', { host_root_setup: null }, ctl)).status).toBe(403);
  });

  it("git.identity is the owner's alone: no agent rewrites the author of platform merges (VM-1337)", async () => {
    await danger({ switch: 'allow_all', on: true, password: PASSWORD, project: 'shop' });
    const patch = { git: { identity: { name: 'Someone Else', email: 'else@shop.example' } } };
    expect((await call('PATCH', '/projects/shop/config', patch, ctl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', patch, runSecret)).status).toBe(403);
    expect((await call('PATCH', '/config', patch, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', patch)).status).toBe(200);
    // An invalid e-mail is refused for the owner too.
    const bad = await call('PATCH', '/projects/shop/config', { git: { identity: { email: 'not-an-address' } } });
    expect(bad.status).toBe(400);
  });

  it("full_access is the owner's alone (403 for controllers, even under allow_all, and runs); audited (VM-36)", async () => {
    await danger({ switch: 'allow_all', on: true, password: PASSWORD });
    await danger({ switch: 'allow_all', on: true, password: PASSWORD, project: 'shop' });
    const on = { full_access: true };
    expect((await call('PATCH', '/projects/shop/config', on, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', on, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', on, runSecret)).status).toBe(403);
    expect(mdb.repos.events.list({ type: 'project.full_access' } as never)).toEqual([]);
    expect((await call('PATCH', '/projects/shop/config', on)).status).toBe(200);
    // Turning it off is the owner's too.
    expect((await call('PATCH', '/projects/shop/config', { full_access: false }, ctl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', { full_access: null })).status).toBe(200);
    // Newest first.
    const audit = (
      mdb.repos.events.list({ type: 'project.full_access' } as never) as unknown as ActivityEvent[]
    ).reverse();
    expect(audit.map((e) => [e.actor, e.project_id, e.data])).toEqual([
      ['owner', project.id, { on: true, layer: 'project' }],
      ['owner', project.id, { on: false, layer: 'project' }],
    ]);
    expect(audit[0]!.summary).toBe('full machine access turned ON for Shop');
  });

  it("test machines are the owner's alone on both layers: 403 for controllers even under allow_all + allow_security_changes, and runs (VM-534)", async () => {
    for (const sw of ['allow_all', 'allow_security_changes'] as const) {
      await danger({ switch: sw, on: true, password: PASSWORD });
      await danger({ switch: sw, on: true, password: PASSWORD, project: 'shop' });
    }
    const on = { test_machines: { enabled: true } };
    expect((await call('PATCH', '/projects/shop/config', on, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', on, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', on, runSecret)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', on)).status).toBe(200);
    expect((await call('PATCH', '/projects/shop/config', { test_machines: { enabled: false } }, ctl)).status).toBe(403);
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' } as never);
    const allow = { settings: { 'runtime.allow_test_machines': true } };
    const denied = await call('PATCH', `/nodes/${node.id}`, allow, globalCtl);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).toContain('only the owner can change runtime.allow_test_machines');
    expect((await call('PATCH', `/nodes/${node.id}`, allow)).status).toBe(200);
  });

  it('a node allows full machine access only by the owner: controllers get 403 (VM-36)', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    const allow = { settings: { 'runtime.allow_full_access': true } };
    await danger({ switch: 'allow_all', on: true, password: PASSWORD });
    const denied = await call('PATCH', `/nodes/${node.id}`, allow, globalCtl);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).toContain('only the owner can change runtime.allow_full_access');
    // Other node settings stay open to the global controller, audited with its name.
    expect((await call('PATCH', `/nodes/${node.id}`, { settings: { 'runs.swap_mb': 256 } }, globalCtl)).status).toBe(
      200,
    );
    expect(mdb.repos.events.list({ type: 'node.updated' } as never).at(-1)).toMatchObject({
      actor: 'controller:global',
    });
    expect((await call('PATCH', `/nodes/${node.id}`, allow)).status).toBe(200);
    expect(mdb.repos.events.list({ type: 'node.full_access' } as never)).toEqual([
      expect.objectContaining({ actor: 'owner', summary: 'node pi: full machine access ALLOWED' }),
    ]);
    expect(
      (await call('PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_full_access': null } }, globalCtl)).status,
    ).toBe(403);
  });

  it('allow_all opens workflow.* and the security keys, audited with the switch named; never controllers.*, host_root_setup or runs (VM-264)', async () => {
    const lanes = { workflow: { max_dev_runs: 1 } };
    // Off: workflow.* is the owner's (decision 57), and so are the approval keys (the rest is the global
    // controller's standing right, VM-346).
    expect((await call('PATCH', '/config', lanes, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/config', SECURITY_PATCH.gates, globalCtl)).status).toBe(403);
    // allow_security_changes alone does not open workflow.*.
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD });
    expect((await call('PATCH', '/config', lanes, globalCtl)).status).toBe(403);
    await danger({ switch: 'allow_security_changes', on: false });

    const on = await danger({ switch: 'allow_all', on: true, password: PASSWORD, revert_after_minutes: 60 });
    expect(on.status).toBe(200);
    expect(on.body.active).toEqual([expect.objectContaining({ switch: 'allow_all', layer: 'global' })]);
    expect((await call('PATCH', '/config', lanes, globalCtl)).status).toBe(200);
    expect((await call('PATCH', '/config', SECURITY_PATCH.gates, globalCtl)).status).toBe(200);
    // The global switch reaches the project layer too (it is part of the project's effective config).
    expect((await call('PATCH', '/projects/shop/config', { workflow: { max_dev_runs: 2 } }, ctl)).status).toBe(200);
    const changed = mdb.repos.events.list({ type: 'config.changed' }).filter((e) => e.actor !== 'owner');
    expect(changed.length).toBeGreaterThanOrEqual(3);
    for (const e of changed) {
      expect(e.summary).toMatch(/\(controller under allow_all\)$/);
      expect(e.data).toMatchObject({ under_switch: 'allow_all' });
    }
    // Never: the switches themselves, the host root setup, run tokens.
    expect((await call('PATCH', '/config', { permissions_presets: { allow_all: null } }, globalCtl)).status).toBe(403);
    expect((await danger({ switch: 'allow_all', on: false }, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/config', { host_root_setup: 'id' }, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', lanes, runSecret)).status).toBe(403);

    // Expired: closed again.
    nowMs += 61 * 60_000;
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 3 } }, globalCtl)).status).toBe(403);
    expect((await call<DangerState>('GET', '/config/danger')).body.active).toEqual([]);
  });

  it('workflow.* defaults to direct, 8 dev runs, 2 merge/test runs, 15 in review and is owner-only (VM-1723, VM-2126)', async () => {
    const view = await call<{ effective: { workflow: object } }>('GET', '/projects/shop/config?effective=1');
    expect(view.body.effective.workflow).toEqual({
      mode: 'direct',
      max_dev_runs: 8,
      max_merge_test_runs: 2,
      max_review_tasks: 15,
    });
    for (const patch of [
      { workflow: { mode: 'parallel' } },
      { workflow: { max_merge_test_runs: 3 } },
      { workflow: { max_review_tasks: 0 } },
    ]) {
      expect((await call('PATCH', '/config', patch, globalCtl)).status).toBe(403);
      expect((await call('PATCH', '/projects/shop/config', patch, ctl)).status).toBe(403);
      expect((await call('PATCH', '/projects/shop/config', patch, runSecret)).status).toBe(403);
    }
    // The security danger switch does not open it.
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD });
    expect((await call('PATCH', '/projects/shop/config', { workflow: { mode: 'parallel' } }, ctl)).status).toBe(403);
    expect((await call('PATCH', '/projects/shop/config', { workflow: { max_merge_test_runs: 9 } })).status).toBe(400);
    expect((await call('PATCH', '/projects/shop/config', { workflow: { mode: 'sometimes' } })).status).toBe(400);
    // The owner sets it, globally or per project.
    expect((await call('PATCH', '/projects/shop/config', { workflow: { mode: 'parallel' } })).status).toBe(200);
    expect((await call('PATCH', '/config', { workflow: { max_merge_test_runs: 3 } })).status).toBe(200);
    expect((await call('PATCH', '/projects/shop/config', { workflow: { max_review_tasks: -1 } })).status).toBe(400);
    expect((await call('PATCH', '/config', { workflow: { max_review_tasks: 20 } })).status).toBe(200);
    expect((await call('PATCH', '/projects/shop/config', { workflow: { max_review_tasks: 0 } })).status).toBe(200);
  });

  it('the sweep turns expired switches off and audits the auto-revert', async () => {
    await danger({ switch: 'allow_approvals', on: true, password: PASSWORD, project: 'shop', revert_after_minutes: 1 });
    await danger({ switch: 'allow_security_changes', on: true, password: PASSWORD, revert_after_minutes: 120 });
    const svc = new ConfigService({ db: mdb, now: () => nowMs });
    expect(svc.revertExpiredDanger()).toBe(0);
    nowMs += 2 * 60_000;
    expect(svc.revertExpiredDanger()).toBe(1);
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({});
    expect(svc.dangerState().active.map((a) => a.switch)).toEqual(['allow_security_changes']);
    nowMs += 3 * 60 * 60_000;
    expect(svc.revertExpiredDanger()).toBe(1);
    expect((await call<{ data: object }>('GET', '/config')).body.data).toEqual({});
  });
});

describe('switches on before the presets (VM-1928)', () => {
  it('the sweep writes the missing preset keys of a switch that is on once', async () => {
    const until = new Date(nowMs + 60 * 60_000).toISOString();
    mdb.repos.config.put({ permissions_presets: { allow_approvals: until } } as never);
    const svc = new ConfigService({ db: mdb, now: () => nowMs });
    svc.revertExpiredDanger();
    type Layer = {
      permissions?: { project_controller?: { inbox?: { approve?: string } } };
      permissions_until?: { global_controller?: Record<string, string> };
    };
    const data = (await call<{ data: Layer }>('GET', '/config')).body.data;
    expect(data.permissions?.project_controller?.inbox?.approve).toBe('allow');
    expect(data.permissions_until?.global_controller?.['inbox.approve']).toBe(until);
    const item = await approval();
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(200);
  });
});

describe('danger mode (task VM-471)', () => {
  it('owner only, global only, timed ≤ 24 h (default 2 h), with its host node; events danger.started/ended', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi5-master', arch: 'arm64' });
    // Controllers and runs never turn it on, not even under allow_all.
    await danger({ switch: 'allow_all', on: true, password: PASSWORD });
    expect((await danger({ switch: 'danger_mode', on: true, password: PASSWORD }, globalCtl)).status).toBe(403);
    expect((await call('PATCH', '/config', { controllers: { danger_mode: true } }, globalCtl)).status).toBe(403);
    await danger({ switch: 'allow_all', on: false });
    // A plain config patch, even the owner's, never turns it on or picks its node.
    expect((await call('PATCH', '/config', { controllers: { danger_mode: true } })).status).toBe(403);
    expect((await call('PATCH', '/config', { controllers: { danger_mode_node: node.id } })).status).toBe(403);
    // Global only, always timed, at most 24 h, a known node.
    expect((await danger({ switch: 'danger_mode', on: true, password: PASSWORD, project: 'shop' })).status).toBe(400);
    expect(
      (await danger({ switch: 'danger_mode', on: true, password: PASSWORD, revert_after_minutes: null })).status,
    ).toBe(400);
    expect(
      (await danger({ switch: 'danger_mode', on: true, password: PASSWORD, revert_after_minutes: 24 * 60 + 1 })).status,
    ).toBe(400);
    expect((await danger({ switch: 'danger_mode', on: true, password: PASSWORD, node: 'nope' })).status).toBe(404);
    expect((await danger({ switch: 'allow_all', on: true, password: PASSWORD, node: 'pi5-master' })).status).toBe(400);
    expect((await danger({ switch: 'danger_mode', on: true })).status).toBe(400);

    const on = await danger({ switch: 'danger_mode', on: true, password: PASSWORD, node: 'pi5-master' });
    expect(on.status).toBe(200);
    expect(on.body.active).toEqual([
      expect.objectContaining({
        switch: 'danger_mode',
        layer: 'global',
        until: new Date(nowMs + 120 * 60_000).toISOString(),
        node: { id: node.id, name: 'pi5-master' },
        banner: 'Danger mode: the Controller acts as you on the host (node pi5-master)',
      }),
    ]);
    const cfg = await call<{ effective: { controllers: Record<string, unknown> } }>('GET', '/config?effective=1');
    expect(cfg.body.effective.controllers).toMatchObject({ danger_mode: true, danger_mode_node: node.id });
    const started = mdb.repos.events.list({ type: 'danger.started' } as never) as unknown as ActivityEvent[];
    expect(started.map((e) => e.data)).toEqual([
      expect.objectContaining({ switch: 'danger_mode', node: { id: node.id, name: 'pi5-master' } }),
    ]);
    // Stop now: off at once; ended, its node cleared.
    expect((await danger({ switch: 'danger_mode', on: false })).body.active).toEqual([]);
    const ended = mdb.repos.events.list({ type: 'danger.ended' } as never) as unknown as ActivityEvent[];
    expect(ended.map((e) => e.data)).toEqual([expect.objectContaining({ reason: 'off' })]);
    const after = await call<{ data: { controllers?: object } }>('GET', '/config');
    expect(after.body.data.controllers ?? {}).toEqual({});
  });

  it("implies allow_all for the global controller only, for the same window; the sweep ends it ('expired')", async () => {
    const lanes = { workflow: { max_dev_runs: 1 } };
    expect((await call('PATCH', '/config', lanes, globalCtl)).status).toBe(403);
    const on = await danger({ switch: 'danger_mode', on: true, password: PASSWORD, revert_after_minutes: 60 });
    expect(on.body.active[0]?.node).toBeNull();
    expect(on.body.active[0]?.banner).toMatch(/\(the master's host\)$/);
    expect((await call('PATCH', '/config', lanes, globalCtl)).status).toBe(200);
    // A project controller gets nothing from it.
    expect((await call('PATCH', '/projects/shop/config', { workflow: { max_dev_runs: 2 } }, ctl)).status).toBe(403);
    nowMs += 61 * 60_000;
    expect((await call('PATCH', '/config', { workflow: { max_dev_runs: 3 } }, globalCtl)).status).toBe(403);
    const svc = new ConfigService({ db: mdb, now: () => nowMs, events: new EventBus({ repos: mdb.repos }) });
    expect(svc.revertExpiredDanger()).toBe(1);
    const ended = mdb.repos.events.list({ type: 'danger.ended' } as never) as unknown as ActivityEvent[];
    expect(ended.map((e) => e.data)).toEqual([expect.objectContaining({ switch: 'danger_mode', reason: 'expired' })]);
    expect((await call<{ data: object }>('GET', '/config')).body.data).toEqual({ workflow: { max_dev_runs: 1 } });
  });
});

describe('global controller standing rights on the global layer (task VM-346)', () => {
  it('changes the security keys without a switch, audited as controller:global; never the approval keys or strict ones', async () => {
    const open = Object.keys(SECURITY_PATCH).filter((k) => !(GLOBAL_KEPT as readonly string[]).includes(k));
    expect(open.length).toBeGreaterThan(5);
    for (const key of open) {
      const patch = SECURITY_PATCH[key as keyof typeof SECURITY_PATCH];
      const res = await call('PATCH', '/config', patch, globalCtl);
      expect([key, res.status, JSON.stringify(res.body).slice(0, 200)]).toEqual([key, 200, expect.any(String)]);
    }
    const changed = mdb.repos.events.list({ type: 'config.changed' }).filter((e) => e.actor === 'controller:global');
    expect(changed).toHaveLength(open.length);
    // Ordinary notification keys are open; destinations, the approve-link URL and approval switches are not.
    expect((await call('PATCH', '/config', { notifications: { digest: '09:00' } }, globalCtl)).status).toBe(200);
    // The table's event rows are ordinary keys too (where notifications go, not who may approve).
    expect(
      (await call('PATCH', '/config', { notifications: { routes: { health: ['webpush'] } } }, globalCtl)).status,
    ).toBe(200);
    // The approve-from-here flags of the notification table (VM-1734), and their retired forms an older client sends.
    for (const notifications of [
      { approvals: { telegram: false } },
      { approvals: { ntfy: true, slack: true } },
      { allow_approvals: false },
      { allow_approvals_channels: { ntfy: true } },
      { ui_url: 'https://example.com' },
    ]) {
      const res = await call('PATCH', '/config', { notifications }, globalCtl);
      expect([JSON.stringify(notifications), res.status]).toEqual([JSON.stringify(notifications), 403]);
    }
    // A channel's destination lives on its integration since VM-1693: url, settings and auth stay the owner's.
    const ntfy = await call<{ id: string }>('POST', '/integrations', {
      name: 'ntfy',
      provider: 'ntfy',
      kinds: ['notify'],
      url: 'https://ntfy.sh',
      settings: { topic: 'owner-topic' },
    });
    expect(ntfy.status).toBe(201);
    for (const patch of [
      { settings: { topic: 'elsewhere' } },
      { url: 'https://ntfy.attacker.example.com' },
      { auth: { method: 'token', secret: 'SOME_SECRET' } },
    ]) {
      const res = await call('PATCH', `/integrations/${ntfy.body.id}`, patch, globalCtl);
      expect([JSON.stringify(patch), res.status]).toEqual([JSON.stringify(patch), 403]);
    }
    // Strict: switches, lanes (decision 57), the host root setup and full access.
    for (const patch of [
      { permissions_presets: { allow_all: FUTURE } },
      { workflow: { max_dev_runs: 2 } },
      { host_root_setup: 'id' },
    ]) {
      expect([JSON.stringify(patch), (await call('PATCH', '/config', patch, globalCtl)).status]).toEqual([
        JSON.stringify(patch),
        403,
      ]);
    }
    // A project controller and a run keep the old rules, on their layer and the global one.
    expect((await call('PATCH', '/projects/shop/config', SECURITY_PATCH.network, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', SECURITY_PATCH.network, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', SECURITY_PATCH.network, runSecret)).status).toBe(403);
    // The global controller on a project layer: no standing right there.
    expect((await call('PATCH', '/projects/shop/config', SECURITY_PATCH.network, globalCtl)).status).toBe(403);
  });
});
