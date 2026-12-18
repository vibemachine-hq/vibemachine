// Config migration (VM-1601, proposal VM-1592 §6): stored layers with retired settings are rewritten at master start
// as a new version with `config.migrated` and one notice per layer naming each change (idempotent); patches with old
// keys are applied as their mapping and answer `deprecated`.
import { readFileSync } from 'node:fs';
import { pinsOfKind, resolveConfig, runNetworkPolicy, type ConfigDocument } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { sweepConfigLayers } from '../src/config/migrate.js';
import type { MasterDatabase } from '../src/db/index.js';
import { agentPolicy, desiredPackages } from '../src/packages/service.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import { memoryDb } from './db.js';

const OLD_GLOBAL = {
  alternation: { review_gate: false, test_review_threshold: 20 },
  runs: { background_hold_minutes: 20 },
};
const OLD_PROJECT = {
  schedule: { mode_windows: { test: ['22:00-06:00'] } },
  modes: { merge: { min_minutes_for_new_task: 0 } },
  failures: { diagnoses_per_hour: 2, auto_diagnose: 'notify' },
};

describe('sweepConfigLayers (VM-1601)', () => {
  it('rewrites each layer with retired keys as a new version, publishes config.migrated and one notice per layer', () => {
    const db = memoryDb();
    const bus = new EventBus({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    db.repos.config.put(OLD_GLOBAL as never);
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(shop.id, { config_overrides: OLD_PROJECT } as never);
    const clean = db.repos.projects.create({ slug: 'clean', name: 'Clean' });
    db.repos.projects.update(clean.id, {
      config_overrides: { models: { dev: { claude: { effort: 'high' } } } },
    } as never);
    const cleanVersion = db.repos.projects.get(clean.id)!.version;
    const globalVersion = db.repos.config.get()!.version;
    const deps = { repos: db.repos, events: bus, transaction: db.transaction, now: () => Date.now() };

    const swept = sweepConfigLayers(deps);
    expect(swept.map((l) => [l.layer, l.project_id, l.changes.map((c) => c.key)])).toEqual([
      [
        'global',
        null,
        ['alternation.review_gate', 'runs.background_hold_minutes', 'alternation.test_review_threshold'],
      ],
      [
        'project',
        shop.id,
        ['schedule.mode_windows.test', 'modes.merge.min_minutes_for_new_task', 'failures.diagnoses_per_hour'],
      ],
    ]);
    // New versions with the history entry; the clean project is untouched.
    expect(db.repos.config.get()).toMatchObject({
      data: { workflow: { max_review_tasks: 20 } },
      version: globalVersion + 1,
    });
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({ failures: { auto_diagnose: 'notify' } });
    expect(db.repos.projects.get(clean.id)!.version).toBe(cleanVersion);
    expect(db.repos.history.list('config', 'global').map((h) => h.version)).toContain(globalVersion + 1);

    // One low-urgency notice per layer, every change on its own line.
    const notices = db.repos.inbox.list({ type: 'notice' });
    expect(notices).toHaveLength(2);
    const global = notices.find((n) => n.project_id === null)!;
    expect(global).toMatchObject({ urgency: 'low', title: 'Settings of the global config were migrated (3 changes)' });
    expect(global.context).toContain(
      '- `alternation.review_gate` false dropped: the review gate is `workflow.max_review_tasks` now (0 = off)',
    );
    expect(global.context).toContain('- `runs.background_hold_minutes` 20 dropped: now fixed at 10');
    // The threshold is the review-queue limit again (VM-2126).
    expect(global.context).toContain(
      '- `alternation.test_review_threshold` 20 → `workflow.max_review_tasks` 20',
    );
    const project = notices.find((n) => n.project_id === shop.id)!;
    expect(project.title).toBe('Settings of project Shop were migrated (3 changes)');
    expect(project.context).toContain(
      '- `schedule.mode_windows.test` [22:00-06:00] dropped: mode windows are gone; `schedule.work_windows` still applies',
    );
    expect(project.context).toContain(
      '- `modes.merge.min_minutes_for_new_task` 0 dropped: derived from the run length (now 7)',
    );
    const events = db.repos.events.list({ type: 'config.migrated' });
    expect(events.map((e) => [e.project_id, e.data.layer, e.data.notice_id])).toEqual(
      expect.arrayContaining([
        [null, 'global', global.id],
        [shop.id, 'project', project.id],
      ]),
    );
    expect(events.find((e) => e.project_id === shop.id)!.data.paths).toEqual([
      'schedule.mode_windows.test',
      'modes.merge.min_minutes_for_new_task',
      'failures.diagnoses_per_hour',
    ]);

    // A second start changes nothing.
    const versions = [db.repos.config.get()!.version, db.repos.projects.get(shop.id)!.version];
    expect(sweepConfigLayers(deps)).toEqual([]);
    expect([db.repos.config.get()!.version, db.repos.projects.get(shop.id)!.version]).toEqual(versions);
    expect(db.repos.inbox.list({ type: 'notice' })).toHaveLength(2);
    db.close();
  });

  it('verification keys (VM-1602): a layer like vibe-machine’s gets the levels and one note per old key', () => {
    const db = memoryDb();
    const bus = new EventBus({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    const vm = db.repos.projects.create({ slug: 'vm', name: 'VM' });
    db.repos.projects.update(vm.id, {
      config_overrides: {
        prompt_builder: {
          dev: { full_gate: 'never', max_tasks: 12 },
          test: { max_tasks: 100, full_suite: 'when_review' },
        },
        alternation: { test_review_threshold: 20, test_max_hours: 2 },
      },
    } as never);
    const swept = sweepConfigLayers({
      repos: db.repos,
      events: bus,
      transaction: db.transaction,
      now: () => Date.now(),
    });
    expect(swept.flatMap((l) => l.changes.map((c) => c.key))).toEqual([
      'prompt_builder.dev.max_tasks',
      'prompt_builder.test.max_tasks',
      'prompt_builder.dev.full_gate',
      'prompt_builder.test.full_suite',
      'alternation.test_review_threshold',
      'alternation.test_max_hours',
    ]);
    // vibe-machine's layer (VM-1606): max_hours 2; the per-run task caps are gone, the threshold is the review-queue
    // limit (VM-2126).
    expect(db.repos.projects.get(vm.id)!.config_overrides).toEqual({
      prompt_builder: { dev: { verification: 'targeted' }, test: { verification: 'full' } },
      cycle: { max_hours: 2 },
      workflow: { max_review_tasks: 20 },
    });
    const [notice] = db.repos.inbox.list({ type: 'notice' });
    expect(notice!.context).toContain(
      '- `prompt_builder.dev.full_gate` never merged into `prompt_builder.dev.verification` targeted',
    );
    expect(notice!.context).toContain('when_review equals every_session');
    db.close();
  });
});

describe('Settings v2: only differences are stored (VM-1683)', () => {
  it('a group set the same for every mode becomes its default once, with a notice; the effective config is unchanged', () => {
    const db = memoryDb();
    const all = (v: unknown) => Object.fromEntries(['dev', 'test', 'merge'].map((m) => [m, v]));
    db.repos.config.put({ run_as: all('root'), network: all({ policy: 'none' }), runtime: { dev: 'host' } } as never);
    const before = resolveConfig({ global: db.repos.config.get()!.data as never }).config;
    const deps = { repos: db.repos, transaction: db.transaction, now: () => Date.now() };
    const [global] = sweepConfigLayers(deps);
    expect(global!.changes.map((c) => [c.key, c.use])).toEqual([
      ['run_as', 'run_as.default'],
      ['network', 'network.default'],
    ]);
    expect(global!.changes[0]!.note).toBe(
      '`run_as` set root for every mode → `run_as.default` (one value; modes listed later are exceptions, VM-1683)',
    );
    const data = db.repos.config.get()!.data;
    expect(data).toEqual({
      run_as: { default: 'root' },
      network: { default: { policy: 'none' } },
      runtime: { dev: 'host' },
    });
    expect(resolveConfig({ global: data as never }).config).toEqual(before);
    expect(db.repos.inbox.get(global!.notice_id)?.context).toContain('`network` set {"policy":"none"} for every mode');
    // Idempotent.
    expect(sweepConfigLayers(deps)).toEqual([]);
  });
});

describe('one finish timeout (VM-1739)', () => {
  it('a finish limit set the same for every mode becomes one value with a notice; run lengths and exceptions stay', () => {
    const db = memoryDb();
    const all = { finish_timeout_minutes: 45 };
    db.repos.config.put({ modes: { dev: { ...all, max_run_minutes: 90 }, test: all, merge: all } } as never);
    const project = db.repos.projects.create({ name: 'Mixed', slug: 'mixed' } as never);
    db.repos.projects.update(project.id, {
      config_overrides: { modes: { dev: { finish_timeout_minutes: 20 }, test: { finish_timeout_minutes: 60 } } },
    });
    const before = resolveConfig({ global: db.repos.config.get()!.data as never }).config;
    const deps = { repos: db.repos, transaction: db.transaction, now: () => Date.now() };
    const swept = sweepConfigLayers(deps);
    expect(swept).toHaveLength(1);
    const [global] = swept;
    expect(global!.layer).toBe('global');
    expect(global!.changes.map((c) => [c.key, c.use])).toEqual([
      ['modes.*.finish_timeout_minutes', 'modes.default.finish_timeout_minutes'],
    ]);
    expect(global!.changes[0]!.note).toBe(
      '`modes.*.finish_timeout_minutes` set 45 for every mode → `modes.default.finish_timeout_minutes` (one value; ' +
        'modes listed later are exceptions, VM-1739)',
    );
    const data = db.repos.config.get()!.data;
    expect(data).toEqual({ modes: { default: { finish_timeout_minutes: 45 }, dev: { max_run_minutes: 90 } } });
    expect(resolveConfig({ global: data as never }).config).toEqual(before);
    expect(db.repos.inbox.get(global!.notice_id)?.type).toBe('notice');
    // The project's differing values are its exceptions: left as they are.
    expect(db.repos.projects.get(project.id)!.config_overrides).toEqual({
      modes: { dev: { finish_timeout_minutes: 20 }, test: { finish_timeout_minutes: 60 } },
    });
    expect(sweepConfigLayers(deps)).toEqual([]);
  });
});

describe('one network policy and one allow list (VM-1738)', () => {
  const lists = {
    dev: ['registry.npmjs.org', 'github.com', 'pypi.org'],
    test: ['registry.npmjs.org', 'github.com', 'playwright.azureedge.net'],
  };
  // Like vibe-machine's global layer: policy full for every mode, lists for dev and test that did nothing.
  const GLOBAL = {
    network: {
      dev: { policy: 'full', allow: lists.dev },
      test: { policy: 'full', allow: lists.test },
      merge: { policy: 'full' },
    },
  };

  it('a layer like vibe-machine’s gets one policy and one list with a notice; every run keeps its network', () => {
    const db = memoryDb();
    db.repos.config.put(GLOBAL as never);
    // Inherits everything; its runs' network is the same before and after.
    const plain = db.repos.projects.create({ slug: 'plain', name: 'Plain' });
    // Its own dev allowlist: the global dev list does not reach it.
    const strict = db.repos.projects.create({ slug: 'strict', name: 'Strict' });
    db.repos.projects.update(strict.id, {
      config_overrides: { network: { dev: { policy: 'allowlist', allow: ['strict.example.com'] } } },
    } as never);
    const networks = () =>
      db.repos.projects.list().map((p) => {
        const c = resolveConfig({
          global: db.repos.config.get()!.data as never,
          project: p.config_overrides as never,
        }).config;
        return (['dev', 'test', 'merge'] as const).map((m) => {
          const policy = runNetworkPolicy(c.network[m].policy, c.prompt_builder[m].forbid);
          // What a run's egress plan reads (planRunNetwork ignores the list unless the policy is allowlist).
          return { policy, allow: policy === 'allowlist' ? c.network[m].allow : null };
        });
      });
    const before = networks();
    const deps = { repos: db.repos, transaction: db.transaction, now: () => Date.now() };
    const swept = sweepConfigLayers(deps);
    expect(swept.map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([
      ['global', ['network.allow', 'network.policy']],
    ]);
    expect(db.repos.config.get()!.data).toEqual({
      network: {
        default: {
          policy: 'full',
          allow: ['registry.npmjs.org', 'github.com', 'pypi.org', 'playwright.azureedge.net'],
        },
      },
    });
    expect(networks()).toEqual(before);
    expect(db.repos.projects.get(plain.id)!.config_overrides).toEqual({});
    const notice = db.repos.inbox.get(swept[0]!.notice_id)!;
    expect(notice.context).toContain(
      '- `network.dev.allow`, `network.test.allow` did nothing (policy full or none) → one list ' +
        '`network.default.allow` (4 hosts)',
    );
    expect(notice.context).toContain('- `network.<mode>.policy` → `network.default.policy` full for every mode');
    expect(sweepConfigLayers(deps)).toEqual([]);
    db.close();
  });

  it('a project whose runs use the inherited list (allowlist, or "no network") keeps the lists apart', () => {
    for (const overrides of [
      { network: { test: { policy: 'allowlist' } } },
      { prompt_builder: { test: { forbid: ['network'] } } },
    ]) {
      const db = memoryDb();
      db.repos.config.put(GLOBAL as never);
      const p = db.repos.projects.create({ slug: 'p', name: 'P' });
      db.repos.projects.update(p.id, { config_overrides: overrides } as never);
      const testList = () =>
        resolveConfig({
          global: db.repos.config.get()!.data as never,
          project: db.repos.projects.get(p.id)!.config_overrides as never,
        }).config.network.test.allow;
      sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
      // test's list still decides that project's runs: it stays test's own; dev's (idle) is the default.
      expect(db.repos.config.get()!.data).toEqual({
        network: { default: { policy: 'full', allow: lists.dev }, test: { allow: lists.test } },
      });
      expect(testList()).toEqual(lists.test);
      db.close();
    }
  });
});

describe('parallel.* → workflow.* (VM-1723; was VM-1642)', () => {
  it("vibe-machine's layer (dev_runs 4, 2 test sessions, cycle 30 / 2 h) ends up in parallel with both kept, and its notice names each change", () => {
    const db = memoryDb();
    const vm = db.repos.projects.create({ slug: 'vm', name: 'VM' });
    // The project layer as stored on 2026-12-13 (`vibem config get`), plus the old tests key.
    db.repos.projects.update(vm.id, {
      config_overrides: {
        parallel: { dev_runs: 4, tests: 'beside_dev', test_sessions: 2 },
        cycle: { size: 30, max_hours: 2 },
      },
    } as never);
    const sweep = () => sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    expect(sweep().flatMap((l) => l.changes.map((c) => [c.key, c.use]))).toEqual([
      ['cycle.size', 'workflow.max_review_tasks'],
      ['parallel.dev_runs', 'workflow.mode'],
      ['parallel.dev_runs', 'workflow.max_dev_runs'],
      ['parallel.test_sessions', 'workflow.max_merge_test_runs'],
      ['parallel.tests', 'workflow.mode'],
    ]);
    expect(db.repos.projects.get(vm.id)!.config_overrides).toEqual({
      cycle: { max_hours: 2 },
      workflow: { max_review_tasks: 30, mode: 'parallel', max_dev_runs: 4, max_merge_test_runs: 2 },
    });
    const [notice] = db.repos.inbox.list({ type: 'notice' });
    expect(notice!.context).toMatch(/`parallel.dev_runs` 4 → `workflow.mode` .*parallel/);
    expect(notice!.context).toContain('`parallel.test_sessions` 2 → `workflow.max_merge_test_runs` 2');
    expect(notice!.context).toMatch(/`parallel.tests` .*beside_dev.* dropped: `workflow.mode` decides it/);
    expect(notice!.context).toContain('`cycle.size` 30 → `workflow.max_review_tasks` 30');
    expect(sweep()).toEqual([]);
    db.close();
  });

  it('VM-1890: stored research/design permission roles go with a notice naming the dev role; dev keeps its own', () => {
    const db = memoryDb();
    db.repos.config.put({
      permissions: { dev: { memory: { write: 'deny' } }, research: { inbox: { read_project: 'deny' } } },
      permissions_until: { research: { 'inbox.read_project': '2026-12-20T00:00:00Z' } },
    } as never);
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(shop.id, { config_overrides: { permissions: { design: { '*': 'allow' } } } } as never);
    const deps = { repos: db.repos, transaction: db.transaction, now: () => Date.now() };

    const swept = sweepConfigLayers(deps);
    expect(swept.map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([
      ['global', ['permissions.research', 'permissions_until.research']],
      ['project', ['permissions.design']],
    ]);
    expect(db.repos.config.get()!.data).toEqual({ permissions: { dev: { memory: { write: 'deny' } } } });
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({});
    const project = db.repos.inbox.list({ type: 'notice' }).find((n) => n.project_id === shop.id)!;
    expect(project.context).toContain(
      '- `permissions.design` {"*":"allow"} dropped: design tasks run as dev runs and use the dev role ' +
        '(`permissions.dev`, Settings › Permissions); set what they need there (VM-1890)',
    );
    expect(sweepConfigLayers(deps)).toEqual([]);
  });

  it('VM-1728: the global account order becomes account priorities; mode lists and a project order go with a note', () => {
    const db = memoryDb();
    const acc = (name: string, priority = 0) =>
      db.repos.accounts.create({ provider: 'claude', name, kind: 'subscription', priority });
    const a = acc('claude-a', 0);
    const b = acc('claude-b', 0);
    const c = acc('claude-c', 3);
    const x = acc('codex-x', 1);
    db.repos.config.put({
      limits: {
        on_limit: 'fallback',
        account_order: ['claude-c', 'gone', 'claude-a'],
        account_strategy: 'balanced',
        accounts: { merge: ['claude-b'], dev: [] },
      },
    } as never);
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(shop.id, { config_overrides: { limits: { account_order: ['claude-b'] } } } as never);
    const sweep = () => sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    const swept = sweep();
    expect(swept.map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([
      ['global', ['limits.account_order', 'limits.account_strategy', 'limits.accounts.merge']],
      ['project', ['limits.account_order']],
    ]);
    // The listed accounts first in their order (an unknown name skipped), then the rest by priority and name.
    const prio = () => Object.fromEntries(db.repos.accounts.list().map((r) => [r.name, r.priority]));
    expect(prio()).toEqual({ 'claude-c': 0, 'claude-a': 1, 'claude-b': 2, 'codex-x': 3 });
    expect(db.repos.accounts.list().map((r) => r.id)).toEqual([c.id, a.id, b.id, x.id]);
    expect(swept[0]!.changes[0]!.note).toBe(
      '`limits.account_order` ["claude-c","gone","claude-a"] → account priorities (claude-c 0, claude-a 1, ' +
        "claude-b 2, codex-x 3): an account's priority picks among the accounts of a provider (VM-1728)",
    );
    expect(db.repos.config.get()!.data).toEqual({ limits: { on_limit: 'fallback' } });
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({});
    // The project's order cannot become global priorities: dropped with the layer note.
    expect(swept[1]!.changes[0]!.note).toContain('set the priorities to keep this order');
    const notices = db.repos.inbox.list({ type: 'notice' }).map((n) => n.context);
    expect(notices.join('\n')).toContain('→ account priorities (claude-c 0');
    expect(sweep()).toEqual([]);
    expect(prio()).toEqual({ 'claude-c': 0, 'claude-a': 1, 'claude-b': 2, 'codex-x': 3 });
    db.close();
  });
});

describe('at master start and in patches (VM-1601)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let shopId: string;
  beforeAll(async () => {
    db = memoryDb();
    db.repos.config.put(OLD_GLOBAL as never);
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    shopId = shop.id;
    db.repos.projects.update(shop.id, { config_overrides: OLD_PROJECT } as never);
    owner = new TokenService({ repos: db.repos }).create({ scope: 'owner' }).secret;
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    db.close();
  });
  const patch = async (url: string, body: object) => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      payload: body,
    });
    return { status: res.statusCode, body: res.json() as ConfigDocument };
  };

  it('the start sweeps stored layers', () => {
    expect(db.repos.config.get()!.data).toEqual({ workflow: { max_review_tasks: 20 } });
    expect(db.repos.projects.get(shopId)!.config_overrides).toEqual({ failures: { auto_diagnose: 'notify' } });
    expect(db.repos.events.list({ type: 'config.migrated' })).toHaveLength(2);
  });

  it('a patch with old keys is applied as their mapping and names them in `deprecated`', async () => {
    const r = await patch('/projects/shop/config', {
      alternation: { review_gate: false, test_review_threshold: 3 },
      modes: { dev: { warn_before_minutes: 5, max_run_minutes: 60 } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      failures: { auto_diagnose: 'notify' },
      modes: { dev: { max_run_minutes: 60 } },
      workflow: { max_review_tasks: 3 },
    });
    expect(r.body.deprecated).toEqual([
      {
        key: 'alternation.review_gate',
        use: 'workflow.max_review_tasks',
        note: '`alternation.review_gate` false dropped: the review gate is `workflow.max_review_tasks` now (0 = off)',
      },
      {
        key: 'modes.dev.warn_before_minutes',
        use: 'modes.dev.max_run_minutes',
        note: '`modes.dev.warn_before_minutes` 5 dropped: derived from the run length (now 15)',
      },
      {
        key: 'alternation.test_review_threshold',
        use: 'workflow.max_review_tasks',
        note: expect.stringMatching(/^`alternation.test_review_threshold` 3 → `workflow.max_review_tasks` 3 /),
      },
    ]);
    const g = await patch('/config', { schedule: { mode_windows: { dev: ['09:00-17:00'] } } });
    expect(g.status).toBe(200);
    expect(g.body.deprecated).toEqual([
      expect.objectContaining({ key: 'schedule.mode_windows.dev', use: 'schedule.work_windows' }),
    ]);
    expect(g.body.data).toEqual({ workflow: { max_review_tasks: 20 } });
    // Only old keys: nothing changes, still answered. A patch without them has no `deprecated`.
    const plain = await patch('/projects/shop/config', { cycle: { max_hours: 2 } });
    expect(plain.status).toBe(200);
    expect(plain.body).not.toHaveProperty('deprecated');
  });
});

describe('parallel.tests default change (VM-1608, migration 0132)', () => {
  const SQL = readFileSync(new URL('../drizzle/0132_tests_default_notice.sql', import.meta.url), 'utf8');
  const notices = (db: MasterDatabase) =>
    db.repos.inbox.list({}).filter((i) => i.dedup_key === 'config-default:parallel.tests');
  const setup = (global: object | null, withRun: boolean) => {
    const db = memoryDb();
    if (global) db.repos.config.put(global as never);
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    if (withRun) db.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    return db;
  };

  it('fresh databases get no notice (the migration ran before any run)', () => {
    const db = memoryDb();
    expect(notices(db)).toEqual([]);
    db.close();
  });

  it('an installation with runs whose global layer never chose gets one notice, once', () => {
    const db = setup({ parallel: { dev_runs: 2 } }, true);
    db.sqlite.exec(SQL);
    db.sqlite.exec(SQL);
    const [item, ...more] = notices(db);
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      type: 'notice',
      urgency: 'low',
      status: 'open',
      project_id: null,
      title: 'Default changed: tests now run beside dev',
      options: [{ key: 'ok', label: 'OK' }],
      default_option: 'ok',
      task_ids: [],
      thread: [],
    });
    expect(item!.context).toContain('Set `parallel.tests: exclusive`');
    expect(Date.parse(item!.auto_resolve_at!)).toBeGreaterThan(Date.now());
    db.close();
  });

  it('none when the global layer set concurrent_test (the sweep writes exclusive) or there are no runs', () => {
    for (const db of [setup({ parallel: { concurrent_test: false } }, true), setup(null, false)]) {
      db.sqlite.exec(SQL);
      expect(notices(db)).toEqual([]);
      db.close();
    }
  });
});

describe('built-in model rules removed (VM-1674, migration 0138)', () => {
  const SQL = readFileSync(new URL('../drizzle/0138_model_rules_notice.sql', import.meta.url), 'utf8');
  const notices = (db: MasterDatabase) =>
    db.repos.inbox.list({}).filter((i) => i.dedup_key === 'config-default:model_policy.rules');
  const setup = (global: object | null, withRun: boolean) => {
    const db = memoryDb();
    if (global) db.repos.config.put(global as never);
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    if (withRun) db.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    return db;
  };

  it('fresh databases get no notice', () => {
    const db = memoryDb();
    expect(notices(db)).toEqual([]);
    db.close();
  });

  it('an installation with runs on the built-in rules gets one notice, once', () => {
    const db = setup({ budget: { daily_usd: 5 } }, true);
    db.sqlite.exec(SQL);
    db.sqlite.exec(SQL);
    const [item, ...more] = notices(db);
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      type: 'notice',
      urgency: 'low',
      status: 'open',
      project_id: null,
      title: 'Default changed: two built-in model rules removed',
      options: [{ key: 'ok', label: 'OK' }],
    });
    expect(item!.context).toContain('"chore: cheaper model"');
    expect(item!.context).toContain('Settings › Model policy rules');
    db.close();
  });

  it('none when the global layer stores its own rules (the sweep notes stored copies) or there are no runs', () => {
    for (const db of [setup({ model_policy: { rules: [] } }, true), setup(null, false)]) {
      db.sqlite.exec(SQL);
      expect(notices(db)).toEqual([]);
      db.close();
    }
  });
});

describe('skills.controller without the built-in file-bug (VM-1733)', () => {
  const OLD = [
    'roadmap-planning',
    'project-config',
    'inbox-triage',
    'troubleshoot-runs',
    'file-bug',
    'pipeline-planning',
    'chat-files',
  ];
  const NEW = OLD.filter((n) => n !== 'file-bug');
  const fileBug = (db: MasterDatabase, projectId: string | null) =>
    db.repos.skills.create({
      project_id: projectId,
      name: 'file-bug',
      description: 'File a VibeMachine bug',
      content: '---\nname: file-bug\ndescription: File a VibeMachine bug\n---\n',
      files: {},
    });

  it('a list equal to the old default loses file-bug with a notice; explicit lists stay; it runs once', () => {
    const db = memoryDb();
    db.repos.config.put({ skills: { controller: OLD, dev: ['vibem-protocol'] } } as never);
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const own = ['roadmap-planning', 'file-bug'];
    db.repos.projects.update(shop.id, { config_overrides: { skills: { controller: own } } } as never);
    const sweep = () => sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    expect(sweep().map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([['global', ['skills.controller']]]);
    expect(db.repos.config.get()!.data).toEqual({ skills: { controller: NEW, dev: ['vibem-protocol'] } });
    expect(resolveConfig({}).config.skills.controller).toEqual(NEW);
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({ skills: { controller: own } });
    const [notice] = db.repos.inbox.list({ type: 'notice' });
    expect(notice!.context).toContain('the built-in skill `file-bug` was removed from VibeMachine (VM-1733)');
    expect(sweep()).toEqual([]);
    db.close();
  });

  it('a custom file-bug skill keeps the pinned list (global skill for every layer, a project skill for its project)', () => {
    const db = memoryDb();
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    for (const p of [shop, other]) {
      db.repos.projects.update(p.id, { config_overrides: { skills: { controller: OLD } } } as never);
    }
    fileBug(db, shop.id);
    const sweep = () => sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    expect(sweep().map((l) => l.project_id)).toEqual([other.id]);
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({ skills: { controller: OLD } });

    // The owner's instance: a custom global skill and the pinned global list.
    const db2 = memoryDb();
    db2.repos.config.put({ skills: { controller: OLD } } as never);
    fileBug(db2, null);
    expect(sweepConfigLayers({ repos: db2.repos, transaction: db2.transaction, now: () => Date.now() })).toEqual([]);
    expect(db2.repos.config.get()!.data).toEqual({ skills: { controller: OLD } });
    db.close();
    db2.close();
  });
});

describe('one agent policy and one pin list (VM-1732)', () => {
  const C1 = '1'.repeat(40); // nixpkgs commits
  const C2 = '2'.repeat(40);
  // vibe-machine's layers (its legacy package list and the docker-client custom entry) plus a pin and a policy of
  // each older kind.
  const GLOBAL = {
    tools: {
      custom: { 'docker-client': { attr: 'docker-client', category: 'containers', description: 'Docker CLI' } },
      pins: { claude: '2.1.325' },
    },
    packages: { pins: { ripgrep: C1 }, shared: ['ripgrep'] },
  };
  const PROJECT = {
    packages: { project: ['docker-client', 'crane', 'gdb'], pins: { gdb: C2 }, agent_policy: 'ask' },
  };

  it("vibe-machine's runs get the same tools and packages after the sweep, and each layer gets a notice", () => {
    const db = memoryDb();
    db.repos.config.put(GLOBAL as never);
    const vm = db.repos.projects.create({ slug: 'vibe-machine', name: 'VibeMachine' });
    db.repos.projects.update(vm.id, { config_overrides: PROJECT } as never);
    const what = () => {
      const project = db.repos.projects.get(vm.id)!;
      const eff = resolveConfig({
        global: db.repos.config.get()!.data as never,
        project: project.config_overrides as never,
      }).config;
      return {
        profiles: desiredPackages(db.repos).profiles.map((p) => ({ ...p, attrs: [...p.attrs].sort() })),
        policy: agentPolicy(db.repos, project),
        toolVersions: pinsOfKind(eff.tools.pins, 'version'),
      };
    };
    const before = what();
    expect(before).toEqual({
      profiles: [
        { scope: 'shared', attrs: [`ripgrep@${C1}`] },
        { scope: 'project', project_id: vm.id, attrs: ['crane', 'docker-client', `gdb@${C2}`] },
      ],
      policy: 'ask',
      toolVersions: { claude: '2.1.325' },
    });
    const swept = sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: () => Date.now() });
    expect(swept.map((l) => [l.layer, l.changes.map((c) => c.key)])).toEqual([
      ['global', ['packages.pins']],
      ['project', ['packages.agent_policy', 'packages.pins']],
    ]);
    expect(db.repos.config.get()!.data).toEqual({
      tools: { ...GLOBAL.tools, pins: { claude: '2.1.325', ripgrep: C1 } },
      packages: { shared: ['ripgrep'] },
    });
    expect(db.repos.projects.get(vm.id)!.config_overrides).toEqual({
      packages: { project: ['docker-client', 'crane', 'gdb'] },
      tools: { agent_policy: 'ask', pins: { gdb: C2 } },
    });
    expect(what()).toEqual(before);
    expect(
      db.repos.inbox
        .list({ type: 'notice' })
        .map((i) => i.context)
        .join('\n'),
    ).toContain('`packages.agent_policy` ask → `tools.agent_policy`');
    db.close();
  });
});
