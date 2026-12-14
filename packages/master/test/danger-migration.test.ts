// Danger switches into presets (VM-1929): the startup config sweep turns stored `controllers.allow_*` (+ `_until`) of
// every layer into `permissions_presets` markers with their permission keys, removes the old keys and posts one notice
// per changed layer naming what moved; danger mode stays and is the global controller's allow_all preset.
import type { DangerState, InboxItem } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import { ConfigService } from '../src/config/index.js';
import { sweepConfigLayers } from '../src/config/migrate.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const NOW = Date.parse('2026-12-14T10:00:00.000Z');
const H1 = '2026-12-14T11:00:00.000Z';
const PAST = '2026-12-14T09:00:00.000Z';
const WEEK = new Date(NOW + 7 * 24 * 60 * 60_000).toISOString();

type Layer = {
  controllers?: Record<string, unknown>;
  permissions_presets?: Record<string, string>;
  permissions?: Record<string, Record<string, Record<string, string>>>;
  permissions_until?: Record<string, Record<string, string>>;
};
const perm = (doc: Layer | undefined, role: string, cap: string) => {
  const [g, a] = cap.split('.') as [string, string];
  return doc?.permissions?.[role]?.[g]?.[a];
};
const until = (doc: Layer | undefined, role: string, cap: string) => doc?.permissions_until?.[role]?.[cap];

function sweep(db: MasterDatabase) {
  return sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => NOW });
}

describe('danger switches become presets (VM-1929)', () => {
  it('a global switch on until a time keeps its time; one on until turned off gets 7 days; one stored off goes', () => {
    const db = memoryDb();
    db.repos.config.put({
      controllers: {
        allow_approvals: true,
        allow_approvals_until: H1,
        allow_all: true,
        allow_all_until: null,
        allow_security_changes: false,
        allow_security_changes_until: null,
        danger_repos: ['shop'],
      },
    } as never);
    const swept = sweep(db);
    expect(swept.map((l) => [l.layer, l.changes.map((c) => [c.key, c.use])])).toEqual([
      [
        'global',
        [
          ['controllers.allow_approvals', 'permissions_presets.allow_approvals'],
          ['controllers.allow_security_changes', null],
          ['controllers.allow_all', 'permissions_presets.allow_all'],
        ],
      ],
    ]);
    const data = db.repos.config.get()!.data as Layer;
    // The old keys are gone; danger mode's workspace stays.
    expect(data.controllers).toEqual({ danger_repos: ['shop'] });
    expect(data.permissions_presets).toEqual({ allow_approvals: H1, allow_all: WEEK });
    // The presets' keys for both controller roles of the global layer, until each preset's end.
    for (const role of ['global_controller', 'project_controller']) {
      expect(perm(data, role, 'inbox.approve')).toBe('allow');
      expect(until(data, role, 'inbox.approve')).toBe(H1);
      expect(perm(data, role, 'config.write_workflow')).toBe('allow');
      expect(until(data, role, 'config.write_workflow')).toBe(WEEK);
      // allow_all + allow_approvals: confirmations skipped until the earlier end.
      expect(until(data, role, 'safety.skip_confirmations')).toBe(H1);
    }
    // One notice for the layer, naming what moved.
    const [notice] = db.repos.inbox.list({ type: 'notice' });
    expect(notice).toMatchObject({ project_id: null, urgency: 'low' });
    expect(notice!.title).toBe('Settings of the global config were migrated (3 changes)');
    expect(notice!.context).toContain(
      `\`controllers.allow_approvals\` on until ${H1} → the \`allow_approvals\` preset`,
    );
    expect(notice!.context).toContain(
      `\`controllers.allow_all\` on until turned off → the \`allow_all\` preset until ${WEEK}`,
    );
    expect(notice!.context).toContain('`controllers.allow_security_changes` (off) removed');
    // Idempotent: a second start changes nothing.
    expect(sweep(db)).toEqual([]);
  });

  it('an expired switch is removed with the keys VM-1928 wrote for it; the owner’s own keys stay', () => {
    const db = memoryDb();
    db.repos.config.put({
      controllers: { allow_security_changes: true, allow_security_changes_until: PAST },
      permissions: {
        global_controller: { config: { write_security: 'allow' }, tasks: { verify: 'allow' } },
      },
      permissions_until: { global_controller: { 'config.write_security': PAST } },
    } as never);
    const [layer] = sweep(db);
    expect(layer!.changes[0]!.note).toContain(`had expired at ${PAST}: removed`);
    const data = db.repos.config.get()!.data as Layer;
    expect(data.controllers).toBeUndefined();
    expect(data.permissions_presets).toBeUndefined();
    expect(data.permissions_until).toBeUndefined();
    expect(data.permissions).toEqual({ global_controller: { tasks: { verify: 'allow' } } });
  });

  it("a project layer's switch is its project controller's preset only, with its own notice", () => {
    const db = memoryDb();
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(shop.id, {
      config_overrides: { controllers: { allow_security_changes: true, allow_security_changes_until: H1 } },
    } as never);
    const clean = db.repos.projects.create({ slug: 'clean', name: 'Clean' });
    const swept = sweep(db);
    expect(swept.map((l) => [l.layer, l.project_id])).toEqual([['project', shop.id]]);
    const data = db.repos.projects.get(shop.id)!.config_overrides as Layer;
    expect(data.permissions_presets).toEqual({ allow_security_changes: H1 });
    expect(perm(data, 'project_controller', 'config.write_security')).toBe('allow');
    expect(until(data, 'project_controller', 'config.write_security')).toBe(H1);
    expect(data.permissions?.global_controller).toBeUndefined();
    expect(db.repos.projects.get(clean.id)!.config_overrides).toEqual({});
    const notices = db.repos.inbox.list({ type: 'notice' });
    expect(notices.map((n) => [n.project_id, n.title])).toEqual([
      [shop.id, 'Settings of project Shop were migrated (1 change)'],
    ]);
  });

  it('keeps danger mode and writes its allow_all preset for the global controller only', () => {
    const db = memoryDb();
    db.repos.config.put({
      controllers: { allow_approvals: false, danger_mode: true, danger_mode_until: H1, danger_mode_node: null },
    } as never);
    sweep(db);
    const data = db.repos.config.get()!.data as Layer;
    expect(data.controllers).toEqual({ danger_mode: true, danger_mode_until: H1, danger_mode_node: null });
    expect(data.permissions_presets).toBeUndefined();
    expect(perm(data, 'global_controller', 'config.write_workflow')).toBe('allow');
    expect(until(data, 'global_controller', 'config.write_workflow')).toBe(H1);
    expect(perm(data, 'project_controller', 'config.write_workflow')).toBeUndefined();
  });
});

describe('a migrated preset through the API (VM-1929)', () => {
  const PASSWORD = 'owner-password-1';
  const fakeHasher: PasswordHasher = {
    hash: async (p) => `fake:${p}`,
    verify: async (h, p) => h === `fake:${p}`,
  };
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let ctl: string;
  let runSecret: string;
  let nowMs: number;

  beforeEach(async () => {
    nowMs = NOW;
    mdb = memoryDb();
    mdb.repos.owner.initialize(`fake:${PASSWORD}`);
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
    mdb.repos.config.put({ controllers: { allow_approvals: true, allow_approvals_until: H1 } } as never);
    sweepConfigLayers({ repos: mdb.repos, transaction: mdb.transaction, now: () => nowMs });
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

  async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as T };
  }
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

  it('shows in the danger state, opens approvals, and danger off removes it with its keys', async () => {
    const state = (await call<DangerState>('GET', '/config/danger')).body;
    expect(state.active).toEqual([expect.objectContaining({ switch: 'allow_approvals', layer: 'global', until: H1 })]);
    const item = await approval();
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, ctl)).status).toBe(200);
    const off = await call<DangerState>('POST', '/config/danger', { switch: 'allow_approvals', on: false });
    expect(off.body.active).toEqual([]);
    const data = (await call<{ data: Layer }>('GET', '/config')).body.data;
    expect(data.permissions_presets).toBeUndefined();
    expect(data.permissions).toBeUndefined();
    const next = await approval();
    expect((await call('POST', `/inbox/${next.id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
  });

  it('expires on its own: the sweep turns it off at its time', async () => {
    nowMs = Date.parse(H1) + 1000;
    const svc = new ConfigService({ db: mdb, now: () => nowMs });
    expect(svc.revertExpiredDanger()).toBe(1);
    expect(svc.dangerState().active).toEqual([]);
    expect((mdb.repos.config.get()!.data as Layer).permissions_presets).toBeUndefined();
  });
});
