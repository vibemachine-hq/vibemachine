// Node resources (task 131): effective allocatable = totals − reserve, owner overrides via PATCH /nodes/:id,
// per-run ceiling ≤ allocatable, null resets to the default, If-Match.
import {
  DEFAULT_CONFIG,
  effectiveNodeResources,
  nodeReserveMemoryMb,
  reserveExplanation,
  type Node,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { resolveRunResources, runResources } from '../src/runs/resources.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const PI = { cpus: 4, ram: { total_mb: 8064, free_mb: 5000 }, disk: { total_mb: 467968, free_mb: 300000 } };

const patch = async (id: string, body: object, headers: Record<string, string> = {}, token = owner) => {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/v1/nodes/${id}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as Node & { error?: { message: string } } };
};

describe('effectiveNodeResources', () => {
  it('defaults: allocatable = totals − reserve (0 CPU, adaptive memory, 20 GB), per-run max = allocatable', () => {
    expect(effectiveNodeResources({}, PI)).toEqual({
      totals: { cpus: 4, memory_mb: 8064, disk_gb: 457, pids: null },
      reserve: { cpus: 0, memory_mb: 806, disk_gb: 20 },
      allocatable: { cpus: 4, memory_mb: 7258, disk_gb: 437, pids: 8192 },
      limits_per_run_max: { cpus: 4, memory_mb: 7258, disk_gb: 437 },
      warnings: [],
      disk: {
        used_mb: null,
        budget_mb: 437 * 1024,
        used_pct: null,
        host_free_pct: 64.1,
        pressure: false,
        below_floor: false,
        accepting_runs: true,
      },
    });
    // Without a heartbeat only owner values and the pid default are known.
    expect(effectiveNodeResources({ allocatable: { cpus: 2 } }, null).allocatable).toEqual({
      cpus: 2,
      memory_mb: null,
      disk_gb: null,
      pids: 8192,
    });
    expect(effectiveNodeResources({ reserve: { cpus: 3.8 } }, PI).allocatable.cpus).toBe(0.5);
  });

  it('adaptive memory reserve (task VM-130): max(768 MB, 10% of RAM), at most 4 GB', () => {
    expect(nodeReserveMemoryMb(4096)).toBe(768);
    expect(nodeReserveMemoryMb(8062)).toBe(806);
    expect(nodeReserveMemoryMb(32768)).toBe(3277);
    expect(nodeReserveMemoryMb(131072)).toBe(4096);
    expect(nodeReserveMemoryMb(null)).toBe(768);
    // An owner value wins.
    expect(effectiveNodeResources({ reserve: { memory_mb: 2048 } }, PI).allocatable.memory_mb).toBe(6016);
    expect(reserveExplanation({})).toMatch(/^memory adaptive: max\(768 MB, 10% of RAM\), at most 4 GB; CPU 0/);
    expect(reserveExplanation({ reserve: { cpus: 1, memory_mb: 1024 } })).toMatch(
      /^set by the owner: cpus, memory_mb\./,
    );
  });

  it('disk: pressure above 90 % of the budget, host floor below 10 % free (task 132)', () => {
    const settings = { allocatable: { disk_gb: 10 } };
    const at = (used: number, free = 300000) =>
      effectiveNodeResources(settings, {
        ...PI,
        disk: { total_mb: 467968, free_mb: free },
        disk_usage: { total_mb: used },
      }).disk;
    expect(at(9000)).toMatchObject({ used_mb: 9000, budget_mb: 10240, used_pct: 87.9, pressure: false });
    expect(at(9300)).toMatchObject({ pressure: true, below_floor: false, accepting_runs: false });
    expect(at(1000, 40000)).toMatchObject({ host_free_pct: 8.5, below_floor: true, accepting_runs: false });
  });

  it('warns about settings beyond the totals and about floors that apply (task 224)', () => {
    expect(effectiveNodeResources({ reserve: { cpus: 3.8 } }, PI).warnings).toEqual([
      'allocatable.cpus uses the floor of 0.5 (total 4 minus reserve 3.8)',
    ]);
    expect(effectiveNodeResources({ allocatable: { cpus: 16 }, reserve: { memory_mb: 9000 } }, PI).warnings).toEqual([
      'allocatable.cpus (16) exceeds the node total (4)',
      'reserve.memory_mb (9000) is not below the node total (8064)',
      'allocatable.memory_mb uses the floor of 256 (total 8064 minus reserve 9000)',
    ]);
    // Unknown totals: nothing to compare with yet.
    expect(effectiveNodeResources({ allocatable: { cpus: 16 } }, null).warnings).toEqual([]);
  });
});

describe('PATCH /nodes/:id resources vs. node totals (task 224)', () => {
  it('refuses allocatable above and reserve at/above the detected totals', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const big = await patch('pi', { resources: { allocatable: { cpus: 16 } } });
    expect(big.status).toBe(400);
    expect(big.body.error!.message).toBe('allocatable.cpus (16) exceeds the node total (4)');
    const reserve = await patch('pi', { resources: { reserve: { memory_mb: 8064 } } });
    expect(reserve.status).toBe(400);
    expect(reserve.body.error!.message).toBe('reserve.memory_mb (8064) is not below the node total (8064)');
    const ok = await patch('pi', { resources: { allocatable: { cpus: 4 }, reserve: { memory_mb: 8000 } } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.effective_resources.warnings).toEqual([
      'allocatable.memory_mb uses the floor of 256 (total 8064 minus reserve 8000)',
    ]);
  });

  it('accepts any value before the first heartbeat and reports it once totals are known', async () => {
    const node = db.repos.nodes.create({ name: 'new', arch: 'arm64' });
    const r = await patch('new', { resources: { allocatable: { cpus: 16 } } });
    expect(r.status).toBe(200);
    expect(r.body.effective_resources.warnings).toEqual([]);
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/nodes/${node.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect((res.json() as Node).effective_resources.warnings).toEqual([
      'allocatable.cpus (16) exceeds the node total (4)',
    ]);
    // A stale value does not block unrelated resource changes; fixing it works.
    expect((await patch('new', { resources: { reserve: { disk_gb: 10 } } })).status).toBe(200);
    expect((await patch('new', { resources: { allocatable: { cpus: 3 } } })).status).toBe(200);
  });
});

describe('per-run maxima after the machine got smaller (VM-2471)', () => {
  const beat = (id: string, totals: typeof PI) =>
    db.repos.nodes.recordHeartbeat(id, { at: new Date().toISOString(), ...totals });
  const settings = (s: object) => patch('vm', { settings: s });
  /** Per-run maxima set on 8 CPUs and 16 GB; then the machine has a Pi's 4 CPUs and 8 GB. */
  const shrunk = async (max: object) => {
    const node = db.repos.nodes.create({ name: 'vm', arch: 'amd64' });
    beat(node.id, { ...PI, cpus: 8, ram: { total_mb: 16384, free_mb: 9000 } });
    expect((await settings(max)).status).toBe(200);
    beat(node.id, PI);
    return node.id;
  };

  it('one that is too high now blocks no other setting; several are fixed one after the other', async () => {
    await shrunk({ 'per_run_max.memory_mb': 12000, 'per_run_max.cpus': 6 });
    expect((await settings({ 'reserve.disk_gb': 10 })).status).toBe(200);
    expect((await settings({ 'allocatable.cpus': 3 })).status).toBe(200);
    expect((await settings({ 'per_run_max.memory_mb': 4000 })).status).toBe(200);
    expect((await settings({ 'per_run_max.cpus': 2 })).status).toBe(200);
  });

  it('a patch that sets one too high, or lowers the allocatable below one that fits, is refused', async () => {
    await shrunk({ 'per_run_max.memory_mb': 12000, 'per_run_max.cpus': 2 });
    const again = await settings({ 'per_run_max.memory_mb': 11000 });
    expect(again.status).toBe(400);
    expect(again.body.error!.message).toBe('limits_per_run_max.memory_mb (11000) exceeds allocatable.memory_mb (7258)');
    const below = await settings({ 'allocatable.cpus': 1 });
    expect(below.body.error?.message).toBe('limits_per_run_max.cpus (2) exceeds allocatable.cpus (1)');
  });

  it('it is a warning of the node, and no run gets more than the machine has', async () => {
    const id = await shrunk({ 'per_run_max.memory_mb': 12000, 'per_run_max.cpus': 6 });
    const node = db.repos.nodes.get(id)!;
    expect(node.effective_resources.warnings).toEqual([
      'limits_per_run_max.cpus (6) exceeds allocatable.cpus (4)',
      'limits_per_run_max.memory_mb (12000) exceeds allocatable.memory_mb (7258)',
    ]);
    const { limits } = resolveRunResources(node, runResources(DEFAULT_CONFIG));
    expect(limits).toMatchObject({ cpus: 4, memory_mb: 7258 });
    // An allocatable from before the change is above the totals itself.
    expect(effectiveNodeResources({ allocatable: { cpus: 7 } }, PI).limits_per_run_max.cpus).toBe(4);
  });
});

describe('values sent in their own fields are checked like settings (VM-2471)', () => {
  it.each([
    [
      { taints: ['dedicated=ci:noschedule'] },
      'taints: dedicated=ci:noschedule — expected key=value:NoSchedule|PreferNoSchedule|NoExecute',
    ],
    [{ taints: ['dedicated=ci'] }, 'taints: dedicated=ci — expected key=value:NoSchedule|PreferNoSchedule|NoExecute'],
    [{ capacity: { max_runs: 1001 } }, 'max_runs must be at most 1000'],
  ])('%j → 400', async (body, message) => {
    const node = db.repos.nodes.create({ name: 'board', arch: 'arm64' });
    const r = await patch('board', body);
    expect([r.status, r.body.error?.message]).toEqual([400, message]);
    expect(db.repos.nodes.get(node.id)).toMatchObject({ taints: [], capacity: { max_runs: 1 } });
  });

  it('an old wrong value of the node does not block a change', async () => {
    db.repos.nodes.create({ name: 'board', arch: 'arm64', taints: ['old=ci'], capacity: { max_runs: 5000 } });
    const taints = ['old=ci', 'dedicated=ci:NoSchedule'];
    expect((await patch('board', { taints, capacity: { max_runs: 5000 } })).status).toBe(200);
    expect((await patch('board', { settings: { taints: [...taints, 'gpu:NoExecute'] } })).status).toBe(200);
    expect((await patch('board', { taints: [...taints, 'new=ci'] })).status).toBe(400);
  });
});

describe('PATCH /nodes/:id (task 131)', () => {
  it('sets resources, labels and taints; validates the per-run ceiling; null resets; If-Match', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const r = await patch('pi', {
      labels: { gpu: 'none' },
      taints: ['slow=yes:PreferNoSchedule'],
      resources: { allocatable: { cpus: 3, memory_mb: 5120 }, limits_per_run_max: { cpus: 2, memory_mb: 3072 } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.labels).toEqual({ gpu: 'none' });
    expect(r.body.resources).toEqual({
      allocatable: { cpus: 3, memory_mb: 5120 },
      limits_per_run_max: { cpus: 2, memory_mb: 3072 },
    });
    expect(r.body.effective_resources.allocatable).toMatchObject({ cpus: 3, memory_mb: 5120, disk_gb: 437 });
    expect(r.body.effective_resources.limits_per_run_max).toEqual({ cpus: 2, memory_mb: 3072, disk_gb: 437 });

    const tooBig = await patch(node.id, { resources: { limits_per_run_max: { memory_mb: 6000 } } });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error!.message).toMatch(
      /limits_per_run_max.memory_mb \(6000\) exceeds allocatable.memory_mb \(5120\)/,
    );
    const unknown = await patch(node.id, { resources: { allocatable: { gpus: 1 } } });
    expect(unknown.status).toBe(400);

    const reset = await patch(node.id, {
      resources: { allocatable: { memory_mb: null }, limits_per_run_max: { cpus: null, memory_mb: null } },
    });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.resources).toEqual({ allocatable: { cpus: 3 } });
    expect(reset.body.effective_resources.allocatable.memory_mb).toBe(7258);

    const stale = await patch(node.id, { labels: {} }, { 'if-match': '"1"' });
    expect(stale.status).toBe(409);
    const fresh = await patch(node.id, { labels: {} }, { 'if-match': `"${reset.body.version}"` });
    expect(fresh.status).toBe(200);

    db.repos.nodes.create({ name: 'x86', arch: 'amd64' });
    expect((await patch('pi', { name: 'x86' })).status).toBe(409);
    expect((await patch('nope', { labels: {} })).status).toBe(404);
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    expect(
      (await patch('pi', { labels: {} }, {}, tokens.create({ scope: `controller:${project.id}` }).secret)).status,
    ).toBe(403);
    // Heartbeats do not bump the version an owner edits against.
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    expect(db.repos.nodes.get(node.id)!.version).toBe(fresh.body.version);
  });
});

describe('GET /nodes role (VM-794)', () => {
  it('master+node for the in-process node (agent memory with the master), node otherwise and before a heartbeat', async () => {
    const local = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const worker = db.repos.nodes.create({ name: 'nuc', arch: 'amd64' });
    const fresh = db.repos.nodes.create({ name: 'new', arch: 'amd64' });
    const memory = (with_master: boolean) => ({ rss_mb: 200, used_mb: 300, peak_mb: 400, limit_mb: 1024, with_master });
    db.repos.nodes.recordHeartbeat(local.id, { at: new Date().toISOString(), ...PI, agent_memory: memory(true) });
    db.repos.nodes.recordHeartbeat(worker.id, { at: new Date().toISOString(), ...PI, agent_memory: memory(false) });
    const get = async (url: string) =>
      (await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${owner}` } })).json() as never;
    const list: { items: Node[] } = await get('/api/v1/nodes');
    expect(Object.fromEntries(list.items.map((n) => [n.name, n.role]))).toEqual({
      pi: 'master+node',
      nuc: 'node',
      new: 'node',
    });
    expect(((await get(`/api/v1/nodes/${local.id}`)) as Node).role).toBe('master+node');
    // Not connected (no node socket in this test): no live protocol and no connection time (VM-26).
    expect(list.items.map((n) => [n.protocol, n.connected_at])).toEqual([
      [null, null],
      [null, null],
      [null, null],
    ]);
    expect(fresh.id).toBeTruthy();
  });
});

describe('GET /nodes/:id runs_resources (task 277)', () => {
  it('sums the requests of active runs and shows live usage per run from the heartbeat', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const res = (cpus: number, memory_mb: number) => ({
      limits: { cpus: 2, memory_mb: 3072, pids: 1024, disk_gb: 20 },
      requests: { cpus, memory_mb, pids: 1024, disk_gb: 20 },
    });
    const task = db.repos.tasks.create({ project_id: project.id, title: 'Login page' } as never);
    const mk = (status: string, resources: object, task_ids: string[] = []) =>
      db.repos.runs.create({
        task_ids,
        project_id: project.id,
        mode: 'dev',
        provider: 'codex',
        model: 'm',
        effort: 'low',
        node_id: node.id,
        status,
        resources,
      } as never);
    const a = mk('running', res(1, 2048), [task.id]);
    const b = mk('queued', res(0.5, 1024));
    mk('succeeded', res(2, 3072)); // ended runs hold nothing
    db.repos.nodes.recordHeartbeat(node.id, {
      at: new Date().toISOString(),
      ...PI,
      run_stats: { [a.id]: { cpu_pct: 35.2, memory_mb: 812.4 } },
      run_disk_mb: { [a.id]: 120 },
    });
    const get = async (url: string) =>
      (await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${owner}` } })).json() as never;
    const view: Node = await get(`/api/v1/nodes/${node.id}`);
    expect(view.runs_resources).toMatchObject({
      active_runs: 2,
      requested: { cpus: 1.5, memory_mb: 3072, pids: 2048, disk_gb: 40 },
    });
    const byId = new Map(view.runs_resources!.runs.map((r) => [r.run_id, r]));
    expect(byId.get(a.id)).toMatchObject({
      status: 'running',
      requests: { cpus: 1, memory_mb: 2048 },
      limits: { cpus: 2, memory_mb: 3072 },
      usage: { cpu_pct: 35.2, memory_mb: 812.4, disk_mb: 120 },
      // Its first task's key and its mode name the row on the node page (VM-704); a run without a task has none.
      mode: 'dev',
      task_key: task.key,
    });
    expect(byId.get(b.id)?.usage).toBeNull();
    expect(byId.get(b.id)?.task_key).toBeNull();
    const list: { items: Node[] } = await get('/api/v1/nodes');
    expect(list.items[0]!.runs_resources?.active_runs).toBe(2);
  });
});

describe('PATCH /nodes/:id settings (task VM-134)', () => {
  it('routes catalog keys to their fields, merges stored ones, null resets, and audits node.updated', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const set = await patch(node.id, {
      settings: {
        'reserve.memory_mb': 1024,
        'per_run_max.cpus': 2,
        max_runs: 3,
        labels: { gpu: 'yes' },
        work_windows: ['Mon-Fri 09:00-18:00'],
        'runs.swap_mb': 512,
        'runtime.allowed_modes': ['dev', 'test'],
        'maintenance.prune_window': 'Sun 03:00-04:00',
      },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.resources).toEqual({ reserve: { memory_mb: 1024 }, limits_per_run_max: { cpus: 2 } });
    expect(set.body.capacity.max_runs).toBe(3);
    expect(set.body.labels).toEqual({ gpu: 'yes' });
    expect(set.body.work_windows).toEqual(['Mon-Fri 09:00-18:00']);
    expect(set.body.settings).toEqual({
      'runs.swap_mb': 512,
      'runtime.allowed_modes': ['dev', 'test'],
      'maintenance.prune_window': 'Sun 03:00-04:00',
    });
    expect(set.body.effective_settings).toMatchObject({
      'reserve.memory_mb': 1024,
      'allocatable.memory_mb': 8064 - 1024,
      'per_run_max.cpus': 2,
      'per_run_default.cpus': 2,
      'runs.swap_mb': 512,
      'runs.cpu_shares': 256,
      max_runs: 3,
    });
    const audit = db.repos.events.list({ type: 'node.updated' });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor).toBe('owner');
    expect((audit[0]!.data as { fields: string[] }).fields.sort()).toEqual(
      [
        'allocatable.memory_mb',
        'labels',
        'maintenance.prune_window',
        'max_runs',
        'per_run_default.cpus',
        // Derived values that followed the reserve are audited too.
        'per_run_default.memory_mb',
        'per_run_max.cpus',
        'per_run_max.memory_mb',
        'reserve.memory_mb',
        'runs.swap_mb',
        'runtime.allowed_modes',
        'work_windows',
      ].sort(),
    );
    // null returns a key to its default; capacity keys get the catalog default.
    const reset = await patch(node.id, { settings: { 'runs.swap_mb': null, max_runs: null, labels: null } });
    expect(reset.body.settings).toEqual({
      'runtime.allowed_modes': ['dev', 'test'],
      'maintenance.prune_window': 'Sun 03:00-04:00',
    });
    expect(reset.body.capacity.max_runs).toBe(1);
    expect(reset.body.labels).toEqual({});
    // Nothing effective changed → no audit entry.
    await patch(node.id, { settings: { 'runs.cpu_shares': null } });
    expect(db.repos.events.list({ type: 'node.updated' })).toHaveLength(2);
  });

  it('refuses unknown keys, bad values and values beyond the node ceilings or totals', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const bad = async (settings: object) => {
      const res = await patch(node.id, { settings });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      return res.body.error!.message;
    };
    expect(await bad({ nope: 1 })).toBe('nope is not a node setting');
    expect(await bad({ 'runs.oom_score_adj': -5 })).toBe('runs.oom_score_adj must be at least 0');
    expect(await bad({ thermal_policy: 'melt' })).toBe('thermal_policy must be one of throttle, refuse, off');
    expect(await bad({ status: 'cordoned' })).toContain('cordon');
    expect(await bad({ 'maintenance.prune_window': 'weekly' })).toContain('expected [days ]HH:MM-HH:MM');
    expect(await bad({ 'disk.gc_target_pct': 95 })).toBe(
      'disk.gc_target_pct (95) must be below disk.gc_threshold_pct (90)',
    );
    expect(await bad({ 'per_run_default.memory_mb': 9000 })).toBe(
      'per_run_default.memory_mb (9000) exceeds the per-run max (7258)',
    );
    expect(await bad({ 'runtime.docker_in_run_max_mb': 9000 })).toBe(
      'runtime.docker_in_run_max_mb (9000) exceeds allocatable.memory_mb (7258)',
    );
    expect(await bad({ 'disk.images_budget_gb': 500 })).toBe(
      'disk.images_budget_gb (500) exceeds allocatable.disk_gb (437)',
    );
    expect(await bad({ 'allocatable.cpus': 8 })).toBe('allocatable.cpus (8) exceeds the node total (4)');
    expect(db.repos.events.list({ type: 'node.updated' })).toHaveLength(0);
  });
});
