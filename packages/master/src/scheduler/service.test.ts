// Scheduler (task 48): simulation with fake nodes (node records + a connected set), a real RunService without a
// dispatcher (started runs stay queued = active) and the real mode choice over tasks.
import { randomBytes } from 'node:crypto';
import { resolveConfig, runProfileKey, type ConfigOverrides, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { LaneService } from '../lanes/index.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { cycleFullReason } from '../tasks/review-gate.js';
import { unclaimedReview } from '../tasks/test-scope.js';
import { isVariant } from '../tasks/design-variants.js';
import { BudgetMonitor } from '../usage/budget.js';
import { deviceTaskFor } from './device-task.js';
import { DeviceService } from '../nodes/devices.js';
import { UsageService } from '../usage/service.js';
import { ownerFixable, Scheduler, streakMs, type SchedulerOptions } from './service.js';
import { HealthItems } from '../inbox/health.js';

let mdb: MasterDatabase;
let runs: RunService;
let accounts: AccountService;
let connected: Set<string>;
let now: number;
const HOUR = 3_600_000;

const node = (name: string, maxRuns = 2) => {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: maxRuns } } as never);
  connected.add(n.id);
  return n;
};

const project = (slug: string, opts: { priority?: number; work?: boolean } = {}): Project => {
  const p = mdb.repos.projects.create({ slug, name: slug, priority: opts.priority ?? 0 } as never);
  if (opts.work !== false) mdb.repos.tasks.create({ project_id: p.id, title: `work of ${slug}` } as never);
  return p;
};

const scheduler = (over: Partial<SchedulerOptions> = {}) =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    now: () => now,
    ...over,
  });

const setGlobal = (data: object) => mdb.repos.config.put(data as never);
const endRun = (slug: string) => {
  const run = mdb.repos.runs
    .list({ status: 'queued' })
    .find((r) => r.project_id === mdb.repos.projects.resolve(slug)!.id) as Run;
  runs.end(run, 'succeeded', 'done', 'test');
};

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  connected = new Set();
  now = Date.now();
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
  });
});
afterEach(() => mdb.close());

describe('Scheduler (task 48)', () => {
  it('fills the global cap, one run per project; a freed slot goes to the waiting project', async () => {
    node('pi', 5);
    project('a');
    project('b');
    project('c');
    const s = scheduler();
    const first = await s.tick();
    expect(first.started.map((x) => x.project)).toEqual(['a', 'b']);
    expect(first.started.every((x) => x.mode === 'dev')).toBe(true);
    expect(mdb.repos.runs.list().every((r) => r.status === 'queued')).toBe(true);
    // Full: nothing more; a/b are not started twice.
    expect(await s.tick()).toMatchObject({ skipped: 'full', started: [] });
    endRun('a');
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['c']);
    // a has work left but the cap is reached again.
    expect((await s.tick()).skipped).toBe('full');
    // The activity names the scheduler as the actor.
    expect(mdb.repos.events.list({ type: 'run.queued' }).every((e) => e.actor === 'scheduler')).toBe(true);
  });

  it('a run the owner took over pauses its project until release (task 81), without taking a slot', async () => {
    node('pi', 5);
    const a = project('a');
    project('b');
    const taken = mdb.repos.runs.create({
      project_id: a.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'idle',
      takeover: true,
    } as never);
    const s = scheduler();
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['b']);
    mdb.repos.runs.update(taken.id, { status: 'stopped', ended_at: new Date().toISOString() } as never);
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['a']);
  });

  it('skips paused projects, workshops, projects without work and outside work windows; config cluster.scheduler off stops it', async () => {
    node('pi', 5);
    project('idle', { work: false });
    const paused = project('paused');
    mdb.repos.projects.update(paused.id, { status: 'paused' } as never);
    // Workshops are chat-first: never started by the loop, work or not (task 328).
    const workshop = project('workshop');
    mdb.repos.projects.update(workshop.id, { kind: 'workshop' });
    const night = project('night');
    // A work window that excludes now (owner time zone UTC).
    const hh = new Date(now + 3 * HOUR).toISOString().slice(11, 13);
    const hh2 = new Date(now + 4 * HOUR).toISOString().slice(11, 13);
    mdb.repos.projects.update(night.id, {
      config_overrides: { schedule: { timezone: 'UTC', work_windows: [`${hh}:00-${hh2}:00`] } },
    } as never);
    project('day');
    setGlobal({ cluster: { scheduler: 'off' } });
    expect(await scheduler().tick()).toMatchObject({ skipped: 'off', started: [] });
    setGlobal({});
    expect((await scheduler().tick()).started.map((x) => x.project)).toEqual(['day']);
  });

  it('review tasks behind a held merge (VM-1540): no test run starts, the status says why; after the merge it does', async () => {
    node('pi', 5);
    const p = project('held', { work: false });
    const dev = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    mdb.repos.runs.update(dev.id, {
      status: 'succeeded',
      started_at: new Date(now - 2 * HOUR).toISOString(),
      ended_at: new Date(now - HOUR).toISOString(),
    } as never);
    const hold = mdb.repos.tasks.create({
      project_id: p.id,
      title: `Owner review before merging run ${dev.id} (untrusted input)`,
      type: 'merge',
      status: 'backlog',
      untrusted: true,
      labels: ['merge', 'untrusted'],
    } as never);
    for (const title of ['A', 'B', 'C', 'D', 'E']) {
      mdb.repos.tasks.create({ project_id: p.id, title, status: 'review', depends_on: [hold.id] } as never);
    }
    for (const tests of ['exclusive', 'beside_dev']) {
      mdb.repos.projects.update(p.id, {
        config_overrides: { workflow: { mode: tests === 'exclusive' ? 'direct' : 'parallel', max_dev_runs: 1 } },
      } as never);
      const s = scheduler();
      expect((await s.tick()).started).toEqual([]);
      expect(s.status().projects.find((x) => x.slug === 'held')?.reason).toContain(
        `test waits: review tasks wait for the owner's merge review ${hold.key}`,
      );
    }
    expect(mdb.repos.runs.list({ project_id: p.id }).map((r) => r.mode)).toEqual(['dev']);
    // The owner merges: the hold task is done and the next pass starts the test session.
    mdb.repos.tasks.update(hold.id, { status: 'done' });
    expect((await scheduler().tick()).started).toMatchObject([{ project: 'held', mode: 'test' }]);
  });

  it('orders by priority, then least recently run; respects per-node max_runs', async () => {
    node('pi', 1);
    const low = project('low', { priority: 5 });
    project('high', { priority: 1 });
    project('fresh', { priority: 5 });
    // `low` ran before; never-run projects come first among equal priorities.
    mdb.repos.runs.create({
      project_id: low.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'succeeded',
    } as never);
    setGlobal({ cluster: { max_parallel_runs: 3 } });
    const s = scheduler();
    const pass = await s.tick();
    // The node takes one run: the highest priority wins, the others are refused for the node's limit.
    expect(pass.started.map((x) => x.project)).toEqual(['high']);
    expect(pass.refused.map((x) => x.project)).toEqual(['fresh', 'low']);
    expect(pass.refused[0]!.reason).toMatch(/pi: at its run limit \(capacity.max_runs 1\)/);
    node('pi-2', 5);
    // Among equal priority the never-run project goes before the one that ran.
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['fresh', 'low']);
  });

  it('slice fairness: a run past slice_hours counts although a parallel one ended a while ago (VM-2310)', async () => {
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 2, slice_hours: 4 } });
    const big = project('big', { priority: 1 });
    mdb.repos.projects.update(big.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 2 } },
    } as never);
    project('small', { priority: 5 });
    const ran = (from: number, to: number | null) => {
      const r = mdb.repos.runs.create({
        project_id: big.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      });
      mdb.repos.runs.update(r.id, {
        status: to === null ? 'running' : 'succeeded',
        started_at: new Date(now + from * HOUR).toISOString(),
        ...(to === null ? {} : { ended_at: new Date(now + to * HOUR).toISOString() }),
      } as never);
    };
    ran(-6, null);
    ran(-5, -0.5);
    expect((await scheduler().tick()).started.map((r) => r.project)).toEqual(['small']);
  });

  it('slice fairness: a project that ran back to back past slice_hours yields to a waiting one', async () => {
    node('pi', 5);
    const busy = project('busy', { priority: 0 });
    project('waiting', { priority: 9 });
    // busy ran 5 h back to back, its last run ended a minute ago.
    for (const [start, end] of [
      [5, 3],
      [3, 1],
      [1, 1 / 60],
    ] as const) {
      const r = mdb.repos.runs.create({
        project_id: busy.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      mdb.repos.runs.update(r.id, {
        status: 'succeeded',
        started_at: new Date(now - start * HOUR).toISOString(),
        ended_at: new Date(now - end * HOUR).toISOString(),
      } as never);
    }
    setGlobal({ cluster: { max_parallel_runs: 1, slice_hours: 4 } });
    expect((await scheduler().tick()).started.map((x) => x.project)).toEqual(['waiting']);
    // Alone, a yielding project still runs.
    endRun('waiting');
    mdb.repos.tasks
      .list(mdb.repos.projects.resolve('waiting')!.id, {})
      .forEach((t) => mdb.repos.tasks.update(t.id, { status: 'done' } as never));
    expect((await scheduler().tick()).started.map((x) => x.project)).toEqual(['busy']);
  });

  it('skips projects cooling down after a stall (task 49)', async () => {
    node('pi', 5);
    const cold = project('cold');
    project('warm');
    const s = scheduler({ cooldownUntil: (p) => (p.id === cold.id ? now + HOUR : null) });
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['warm']);
  });

  it('skips projects held after repeated setup failures and says why (task VM-49)', async () => {
    node('pi', 5);
    const held = project('held');
    project('fine');
    const error = 'workspace: remote transport file is not allowed on this node';
    const s = scheduler({ setupHold: (p) => (p.id === held.id ? error : null) });
    expect(s.status().projects.find((p) => p.slug === 'held')).toMatchObject({
      state: 'waiting',
      reason: expect.stringMatching(/^waiting after setup failure: workspace: remote transport file/),
    });
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['fine']);
  });

  it('skips projects that need secrets and says which (task VM-1517)', async () => {
    node('pi', 5);
    const held = project('held');
    project('fine');
    const hold = 'project held needs secrets: LIB_TOKEN (repo lib) — add them';
    const s = scheduler({ secretsHold: (p) => (p.id === held.id ? hold : null) });
    expect(s.status().projects.find((p) => p.slug === 'held')).toMatchObject({ state: 'waiting', reason: hold });
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['fine']);
  });

  it('names the pause point that paused a project and lists pending ones (task VM-175)', () => {
    node('pi', 5);
    const stopped = project('stopped');
    const watched = project('watched');
    project('plain');
    mdb.repos.projects.update(stopped.id, { status: 'paused' } as never);
    const s = scheduler({
      pauseState: (p) =>
        p.id === stopped.id
          ? { paused_by: 'after milestone M5', pending: [] }
          : p.id === watched.id
            ? {
                paused_by: null,
                pending: [{ id: '01J00000000000000000000001', label: 'after VM-9 done', focus: true }],
              }
            : null,
    });
    const state = (slug: string) => s.status().projects.find((p) => p.slug === slug);
    expect(state('stopped')).toMatchObject({
      state: 'waiting',
      reason:
        'the project is paused — pause point reached: after milestone M5: automatic runs stopped; manual runs and ' +
        'active runs continue (resume to continue)',
      pause: { paused_by: 'after milestone M5' },
    });
    expect(state('watched')).toMatchObject({ state: 'ready', pause: { pending: [{ label: 'after VM-9 done' }] } });
    expect(state('plain')).not.toHaveProperty('pause');
  });

  it('a daily budget breach stops the run and holds the project; the others keep running (task 55)', async () => {
    node('pi', 5);
    const shop = project('shop');
    project('blog');
    mdb.repos.projects.update(shop.id, { config_overrides: { budget: { daily_usd: 3 } } } as never);
    const budget = new BudgetMonitor({
      repos: mdb.repos,
      stopRun: (run, reason) => runs.stop(run, 'system', reason),
      now: () => now,
    });
    const usage = new UsageService({ repos: mdb.repos, afterRecord: (run) => budget.check(run), now: () => now });
    const s = scheduler({ cooldownUntil: (p) => budget.holdUntil(p) });
    expect((await s.tick()).started.map((x) => x.project).sort()).toEqual(['blog', 'shop']);
    const run = mdb.repos.runs.list({ project_id: shop.id })[0] as Run;
    usage.record(run, new Date(now).toISOString(), { usage: { input: 1, output: 1, cost_usd: 3.2 } as never });
    await new Promise((r) => setTimeout(r, 0));
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'stopped',
      reason: 'budget: shop spent $3.20 in 24 h, budget.daily_usd $3.00',
    });
    expect(mdb.repos.inbox.list({ project_id: shop.id }).map((i) => i.type)).toEqual(['limit']);
    expect(budget.holdMessage(mdb.repos.projects.get(shop.id)!)).toMatch(
      /^daily budget reached: shop spent \$3\.20 of \$3\.00 in 24 h; held until 20\d\d-.*continue/,
    );
    endRun('blog');
    // Held: only blog starts again; after the rolling window shop runs again.
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['blog']);
    endRun('blog');
    now += 24 * HOUR + 2 * 60_000;
    expect((await s.tick()).started.map((x) => x.project).sort()).toEqual(['blog', 'shop']);
  });

  it('a project that cannot be placed is reported once per reason, not on every tick', async () => {
    project('a');
    const logs: string[] = [];
    const s = scheduler({ log: (msg, data) => logs.push(`${msg} ${String(data?.reason)}`) });
    expect((await s.tick()).refused).toEqual([{ project: 'a', reason: 'no nodes have joined this master' }]);
    await s.tick();
    expect(logs).toEqual(['scheduler could not start a run no nodes have joined this master']);
    node('pi');
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['a']);
  });

  it('events trigger a pass soon after; passes never overlap', async () => {
    node('pi', 5);
    let calls = 0;
    const slow: SchedulerOptions['runs'] = {
      start: async (p, body, actor, opts) => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return runs.start(p, body, actor, opts);
      },
    };
    const s = scheduler({ runs: slow, tickMs: 3_600_000, eventDelayMs: 5, minGapMs: 0 });
    s.start();
    // A pass is running (started by start()); a second tick is coalesced.
    expect((await s.tick()).skipped).toBe('busy');
    project('late');
    s.onEvent({ type: 'task.created' });
    s.onEvent({ type: 'run.queued' }); // not a trigger
    const end = Date.now() + 2000;
    while (calls === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 80));
    s.stop();
    expect(calls).toBe(1);
    expect(mdb.repos.runs.list()).toHaveLength(1);
  });
});

describe('device tasks (VM-2)', () => {
  const ESP = {
    kind: 'serial' as const,
    match: { vendor: '10c4', product: 'ea60', serial: 'ESP-1' },
    name: 'CP2102 USB UART',
    dev_path: '/dev/ttyUSB0',
  };
  const deviceScheduler = () =>
    scheduler({
      deviceTask: (p, lane, mode) => deviceTaskFor(new TaskService({ db: mdb }), p.id, lane, mode),
    });

  it('a task waiting for a missing device starts once it is plugged in, on the node that has it', async () => {
    node('pi', 5);
    const x86 = node('x86', 5);
    const devices = new DeviceService({ repos: mdb.repos, runActive: () => true });
    // The owner set the device up while it was plugged in, then it was unplugged.
    devices.sync(x86.id, [ESP]);
    const esp = mdb.repos.devices.list(x86.id)[0]!;
    mdb.repos.devices.update(esp.id, { label: 'esp32', expose: true, exclusive: true, all_projects: true });
    devices.sync(x86.id, []);
    const p = project('hw', { work: false });
    const task = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'flash the board',
      requirements: { devices: ['ESP32'] },
    } as never);
    const s = deviceScheduler();

    // Unplugged: no work in any mode, nothing starts (and no empty dev run that could not get the device).
    expect(new TaskService({ db: mdb }).next(p.id, 'dev').task).toBeNull();
    expect((await s.tick()).started).toEqual([]);
    expect(mdb.repos.runs.list()).toHaveLength(0);
    // The status names the wait, not an empty backlog (VM-398).
    expect(s.status().projects.find((x) => x.slug === 'hw')).toMatchObject({
      state: 'idle',
      reason: `no work in any mode; ready dev tasks wait: ${task.key} needs devices ESP32 (none free on a ready node)`,
    });

    // Plugged in: the next pass starts a run for exactly that task, placed on x86.
    devices.sync(x86.id, [ESP]);
    const pass = await s.tick();
    expect(pass.started).toHaveLength(1);
    const run = mdb.repos.runs.get(pass.started[0]!.run)!;
    expect(run.task_ids).toEqual([task.id]);
    expect(run.node_id).toBe(x86.id);
    expect(run.mode).toBe('dev');
  });

  it('a review task that needs a device gets a test session started for it, on the node with the device (VM-502)', async () => {
    node('pi', 5);
    const x86 = node('x86', 5);
    const devices = new DeviceService({ repos: mdb.repos, runActive: () => true });
    devices.sync(x86.id, [ESP]);
    const esp = mdb.repos.devices.list(x86.id)[0]!;
    mdb.repos.devices.update(esp.id, { label: 'esp32', expose: true, exclusive: true, all_projects: true });
    const p = project('hw', { work: false });
    // A plain review task ranks first; the hardware one would never reach a session started without it.
    mdb.repos.tasks.create({ project_id: p.id, title: 'docs', priority: 0, status: 'review' } as never);
    const hw = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'flash the board',
      priority: 5,
      status: 'review',
      requirements: { devices: ['esp32'] },
    } as never);
    const pass = await deviceScheduler().tick();
    expect(pass.started).toMatchObject([{ project: 'hw', mode: 'test' }]);
    const run = mdb.repos.runs.get(pass.started[0]!.run)!;
    expect(run).toMatchObject({ mode: 'test', task_ids: [hw.id], node_id: x86.id });
  });

  it('a review task whose device is unplugged does not hold the test session (VM-502)', async () => {
    node('pi', 5);
    const p = project('hw', { work: false });
    mdb.repos.tasks.create({ project_id: p.id, title: 'docs', status: 'review' } as never);
    mdb.repos.tasks.create({
      project_id: p.id,
      title: 'flash the board',
      status: 'review',
      requirements: { devices: ['esp32'] },
    } as never);
    const pass = await deviceScheduler().tick();
    expect(pass.started).toMatchObject([{ project: 'hw', mode: 'test' }]);
    expect(mdb.repos.runs.get(pass.started[0]!.run)!.task_ids).toEqual([]);
    expect(new TaskService({ db: mdb }).next(p.id, 'test', { hardware: true }).task).toBeNull();
  });

  it('runs skip device tasks; placement refuses nodes without the device or with it locked', async () => {
    node('pi', 5);
    const x86 = node('x86', 5);
    const devices = new DeviceService({
      repos: mdb.repos,
      runActive: (id) => mdb.repos.runs.get(id)?.ended_at == null,
    });
    devices.sync(x86.id, [ESP]);
    const esp = mdb.repos.devices.list(x86.id)[0]!;
    mdb.repos.devices.update(esp.id, { label: 'esp32', expose: true, exclusive: true, all_projects: true });
    const p = project('hw', { work: false });
    const hw = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'flash the board',
      priority: 0,
      requirements: { devices: ['esp32'] },
    } as never);
    const plain = mdb.repos.tasks.create({ project_id: p.id, title: 'docs', priority: 3 } as never);
    const tasks = new TaskService({ db: mdb });
    // The owner (no run) sees the device task first; a run started without it gets the plain task instead.
    expect(tasks.next(p.id, 'dev').task?.id).toBe(hw.id);
    const other = await runs.start(p, { node: 'pi' }, 'owner');
    expect(tasks.next(p.id, 'dev', { runId: other.id }).task?.id).toBe(plain.id);
    // Forced on the node without the device: refused with the reason.
    await expect(runs.start(p, { task: hw.key, node: 'pi' }, 'owner')).rejects.toMatchObject({
      details: { reason: 'no_placement', nodes: ['pi: device "esp32": no device has that label'] },
    });
    // Without a node: placed on x86; dispatch locks the device, so a second one waits.
    const first = await runs.start(p, { task: hw.key }, 'owner');
    expect(first.node_id).toBe(x86.id);
    expect(tasks.next(p.id, 'dev', { runId: first.id }).task?.id).toBe(hw.id);
    // Placement is tested with a distinct task. The first is already claimed (VM-2021).
    const second = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'second flash',
      requirements: hw.requirements,
    } as never);
    devices.acquire(first.id, x86.id, ['esp32'], p.id);
    await expect(runs.start(p, { task: second.key }, 'owner')).rejects.toMatchObject({
      details: {
        nodes: [`pi: device "esp32": no device has that label`, `x86: device "esp32": it is in use by run ${first.id}`],
      },
    });
    expect(tasks.next(p.id, 'dev').task?.id).toBe(plain.id);
  });

  it('device events trigger a pass', async () => {
    let calls = 0;
    const s = scheduler({
      runs: { start: async () => (calls++, Promise.reject(new Error('no'))) },
      tickMs: 3_600_000,
      eventDelayMs: 5,
      minGapMs: 0,
    });
    node('pi', 5);
    project('p');
    s.start();
    await new Promise((r) => setTimeout(r, 50));
    const before = calls;
    s.onEvent({ type: 'device.connected' } as never); // published by DeviceService, outside the typed union
    const end = Date.now() + 2000;
    while (calls === before && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    s.stop();
    expect(calls).toBeGreaterThan(before);
  });
});

describe('streakMs', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 10, 26, 12) + h * HOUR).toISOString();
  const T = Date.UTC(2026, 10, 26, 12);
  const run = (s: number, e: number | null) => ({
    created_at: at(s),
    started_at: at(s),
    ended_at: e === null ? null : at(e),
  });
  it('measures back-to-back runs up to now and resets after a gap', () => {
    expect(streakMs([], T)).toBe(0);
    expect(streakMs([run(-3, -2), run(-2, null)], T)).toBe(3 * HOUR);
    // A gap over 10 min splits stretches.
    expect(streakMs([run(-5, -4), run(-2, -0.05)], T)).toBe(2 * HOUR);
    // Last run ended long ago: no stretch.
    expect(streakMs([run(-5, -1)], T)).toBe(0);
  });

  it('parallel runs count together (VM-2310): a run still going leaves no gap', () => {
    // The run started last ended half an hour ago, the longer one goes on.
    expect(streakMs([run(-6, null), run(-5, -0.5)], T)).toBe(6 * HOUR);
    // A short run that ended long ago lies between the two active ones.
    expect(streakMs([run(-6, null), run(-5, -4), run(-1, null)], T)).toBe(6 * HOUR);
    expect(streakMs([run(-6, null), run(-1, null)], T)).toBe(6 * HOUR);
  });
});

describe('Scheduler with parallel lanes (SPEC §17.35, task 475)', () => {
  let lanes: LaneService;
  let p: Project;
  const tasks: Record<string, string> = {};

  const laneScope = (projectId: string, lane: string | null) => lanes.scope(projectId, lane);
  const laneScheduler = () =>
    scheduler({
      lanes: {
        open: (id) => lanes.openLanes(id),
        hasDevWork: (id, lane) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane }).task !== null,
      },
    });
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const laneKeyOf = (r: Run) => (r.lane_id ? mdb.repos.lanes.get(r.lane_id)!.key : 'main');

  beforeEach(() => {
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    lanes = new LaneService({
      db: mdb,
      events,
      config: (project) =>
        resolveConfig({
          global: (mdb.repos.config.get()?.data ?? {}) as ConfigOverrides,
          project: (mdb.repos.projects.get(project.id)?.config_overrides ?? {}) as ConfigOverrides,
        }).config,
    });
    // RunService knowing the lanes (like app.ts).
    const base = runs as unknown as { opts: Record<string, unknown> };
    base.opts.lanes = {
      load: (pr: Project, ref: string) => lanes.load(pr, ref),
      ofTask: (t: never) => lanes.laneOfTask(t),
    };
    p = project('lanes', { work: false });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
    for (const name of ['web', 'node', 'docs']) {
      tasks[name] = mdb.repos.tasks.create({ project_id: p.id, title: `${name} work`, status: 'ready' } as never).id;
    }
    lanes.open(
      p,
      { name: 'Web', tasks: [tasks.web!], owned_paths: ['packages/web/**'], justification: 'disjoint files' },
      {
        actor: 'owner',
        kind: 'owner',
      },
    );
    lanes.open(
      p,
      { name: 'Node', tasks: [tasks.node!], owned_paths: ['packages/node/**'], justification: 'disjoint files' },
      {
        actor: 'owner',
        kind: 'owner',
      },
    );
  });

  it('one dev run per lane plus the main stream, each picking only its own tasks; busy streams wait', async () => {
    const pass = await laneScheduler().tick();
    expect(pass.started).toHaveLength(3);
    expect(active().map(laneKeyOf).sort()).toEqual(['A', 'B', 'main']);
    const next = (r: Run) => new TaskService({ db: mdb, laneScope }).next(p.id, 'dev', { runId: r.id }).task?.id;
    const byLane = Object.fromEntries(active().map((r) => [laneKeyOf(r), next(r)]));
    expect(byLane).toEqual({ A: tasks.web, B: tasks.node, main: tasks.docs });
    // Everything busy: nothing more starts.
    expect((await laneScheduler().tick()).started).toHaveLength(0);
    expect(active().filter((r) => r.lane_id !== null)).toHaveLength(2);
    // Manual starts: by lane (dev only), implied by a lane's task; refused for a closed lane.
    const a = mdb.repos.lanes.getByKey(p.id, 'A')!;
    expect((await runs.start(p, { lane: 'a' }, 'owner')).lane_id).toBe(a.id);
    expect((await runs.start(p, { task: mdb.repos.tasks.get(tasks.node!)!.key }, 'owner')).lane_id).toBe(
      mdb.repos.lanes.getByKey(p.id, 'B')!.id,
    );
    await expect(runs.start(p, { lane: 'A', mode: 'test' }, 'owner')).rejects.toMatchObject({ statusCode: 409 });
    lanes.close(a, 'done', 'owner');
    await expect(runs.start(p, { lane: 'A' }, 'owner')).rejects.toMatchObject({ statusCode: 409 });
    await expect(runs.start(p, { lane: 'Z' }, 'owner')).rejects.toMatchObject({ statusCode: 404 });
  });

  it("two ordered lanes run in parallel, each taking its own list in order, never the other lane's tasks (VM-863)", async () => {
    const owner = { actor: 'owner', kind: 'owner' } as const;
    const mk = (title: string, priority: number) =>
      mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', priority } as never);
    // Priorities would interleave the lists; the order is what counts.
    const web = [mk('web 1', 3), mk('web 2', 1), mk('web 3', 2)];
    const nodeTasks = [mk('node 1', 3), mk('node 2', 2)];
    mdb.repos.tasks.update(tasks.docs!, { status: 'cancelled' } as never);
    const a = mdb.repos.lanes.getByKey(p.id, 'A')!;
    const b = mdb.repos.lanes.getByKey(p.id, 'B')!;
    lanes.update(a, { ordered: true, tasks: [...web.map((t) => t.key), tasks.web!] }, owner);
    lanes.update(b, { ordered: true, tasks: [...nodeTasks.map((t) => t.key), tasks.node!] }, owner);
    expect((await laneScheduler().tick()).started).toHaveLength(2);
    expect(active().map(laneKeyOf).sort()).toEqual(['A', 'B']);
    const service = new TaskService({ db: mdb, laneScope });
    const nextOf = (key: string) => {
      const run = active().find((r) => laneKeyOf(r) === key)!;
      return service.next(p.id, 'dev', { runId: run.id }).task?.title;
    };
    expect([nextOf('A'), nextOf('B')]).toEqual(['web 1', 'node 1']);
    // Lane A moves on (its first task in review); lane B stays on its first task.
    mdb.repos.tasks.update(web[0]!.id, { status: 'review' } as never);
    expect([nextOf('A'), nextOf('B')]).toEqual(['web 2', 'node 1']);
    // A stopped lane waits; the other lane goes on and nothing of A leaks into B (or the main stream).
    mdb.repos.tasks.update(web[1]!.id, { status: 'blocked' } as never);
    mdb.repos.tasks.update(nodeTasks[0]!.id, { status: 'done' } as never);
    expect([nextOf('A'), nextOf('B')]).toEqual([undefined, 'node 2']);
    expect(service.next(p.id, 'dev', { lane: null }).task).toBeNull();
    for (const r of active()) runs.end(r, 'succeeded', 'done', 'test');
    // The template database's clock is far behind the scheduler's: the cycle must not close early here (VM-1606).
    const overrides = mdb.repos.projects.get(p.id)!.config_overrides;
    mdb.repos.projects.update(p.id, { config_overrides: { ...overrides, cycle: { max_hours: 100_000 } } } as never);
    const pass = await laneScheduler().tick();
    // Lane B goes on; web 1 in review gets its test session at once (workflow.mode parallel, VM-1786).
    expect(pass.started.map((x) => x.mode).sort()).toEqual(['dev', 'test']);
    expect(
      active()
        .filter((r) => r.mode === 'dev')
        .map(laneKeyOf),
    ).toEqual(['B']);
  });

  it('workflow.max_dev_runs caps the dev runs of the project; paused lanes and lanes without work do not start', async () => {
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 2 } } } as never);
    expect((await laneScheduler().tick()).started).toHaveLength(2);
    expect(active().map(laneKeyOf).sort()).toEqual(['A', 'B']);
    for (const r of active()) runs.end(r, 'succeeded', 'done', 'test');
    // Lane A paused (merge conflict), lane B's task done: only the main stream starts.
    const a = mdb.repos.lanes.getByKey(p.id, 'A')!;
    mdb.repos.lanes.update(a.id, { paused: { reason: 'merge conflict', task_id: null, at: new Date().toISOString() } });
    mdb.repos.tasks.update(tasks.node!, { status: 'review' } as never);
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_every_runs: 99, test_review_threshold: 99 },
    });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 2 } } } as never);
    expect((await laneScheduler().tick()).started).toHaveLength(1);
    expect(active().map(laneKeyOf)).toEqual(['main']);
  });

  it('dev work only in a paused lane does not stall the loop: a test session runs, else the pass says why (task 478)', async () => {
    // Only lane A has dev work (B's and the main stream's tasks are done); lane A is paused for its merge task.
    mdb.repos.tasks.update(tasks.node!, { status: 'done' } as never);
    mdb.repos.tasks.update(tasks.docs!, { status: 'done' } as never);
    const a = mdb.repos.lanes.getByKey(p.id, 'A')!;
    mdb.repos.lanes.update(a.id, { paused: { reason: 'merge conflict', task_id: null, at: new Date().toISOString() } });
    setGlobal({ cluster: { max_parallel_runs: 8 }, alternation: { test_every_runs: 99, test_review_threshold: 99 } });
    // Nothing to verify (lane A's ready task is no reason to test): no start, but a reason instead of a silent pass.
    const idle = await laneScheduler().tick();
    expect(idle.started).toHaveLength(0);
    expect(idle.refused).toEqual([{ project: 'lanes', reason: 'dev work waits in paused lanes: A (merge conflict)' }]);
    // A task in review (e.g. the merge task): the test session that verifies it starts, alone.
    mdb.repos.tasks.create({ project_id: p.id, title: 'merge', status: 'review' } as never);
    const pass = await laneScheduler().tick();
    expect(pass.started.map((s) => s.mode)).toEqual(['test']);
    expect(active()).toEqual([expect.objectContaining({ mode: 'test', lane_id: null })]);
  });

  it.each([false, true])(
    'a merge task while a dev run holds the main stream and review is full starts the merge run (VM-506, beside dev %s)',
    async (concurrent) => {
      setGlobal({
        cluster: { max_parallel_runs: 8 },
        alternation: { test_review_threshold: 2 },
      });
      mdb.repos.projects.update(p.id, {
        config_overrides: { workflow: { mode: concurrent ? 'parallel' : 'direct', max_dev_runs: 3 } },
      } as never);
      // An owner-started dev run on the main stream (the lanes' tasks are done).
      mdb.repos.tasks.update(tasks.web!, { status: 'done' } as never);
      mdb.repos.tasks.update(tasks.node!, { status: 'done' } as never);
      const dev = await runs.start(p, { mode: 'dev' }, 'owner');
      expect(dev.lane_id).toBeNull();
      for (const t of ['a', 'b']) mdb.repos.tasks.create({ project_id: p.id, title: t, status: 'review' } as never);
      mdb.repos.tasks.create({ project_id: p.id, title: 'merge it', type: 'merge', status: 'ready' } as never);
      const s = laneScheduler();
      if (!concurrent) {
        // Direct mode (VM-1785): phases never overlap — the merge run waits for the dev run.
        expect((await s.tick()).started).toEqual([]);
        runs.end(dev, 'succeeded', 'done', 'dev');
        expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
        // The merge phase runs alone: the due test (two tasks in review) waits for it.
        expect((await s.tick()).started).toEqual([]);
        expect(active().map((r) => r.mode)).toEqual(['merge']);
        return;
      }
      const pass = await s.tick();
      // Parallel (VM-1786): the merge run and the test session start beside the main-stream dev run in one pass.
      expect(pass.started.map((x) => x.mode)).toEqual(['merge', 'test']);
      expect(
        active()
          .map((r) => r.mode)
          .sort(),
      ).toEqual(['dev', 'merge', 'test']);
      const st = s.status().projects.find((x) => x.slug === 'lanes')!;
      expect(st.state).toBe('running');
      // The queued merge run claims the merge task at dispatch: no second one for it meanwhile.
      expect(st.waits).toEqual([expect.stringMatching(/^merge waits: merge run [0-9A-Z]{6} picks its tasks first$/)]);
    },
  );

  it('never starts a lane run whose tasks/next is empty; a later subtask of a lane task is lane work (VM-505)', async () => {
    mdb.repos.tasks.update(tasks.docs!, { status: 'done' } as never);
    // Lane A's task waits for a task in `waiting`; lane B's task becomes a container of a subtask filed later.
    const blocker = mdb.repos.tasks.create({ project_id: p.id, title: 'owner check', status: 'waiting' } as never);
    mdb.repos.tasks.update(tasks.web!, { depends_on: [blocker.id] } as never);
    const sub = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'node subtask',
      status: 'ready',
      parent_id: tasks.node!,
    } as never);
    const pass = await laneScheduler().tick();
    // Only lane B starts (for the subtask); lane A and the main stream would find nothing.
    expect(pass.started).toHaveLength(1);
    expect(active().map(laneKeyOf)).toEqual(['B']);
    const run = active()[0]!;
    expect(new TaskService({ db: mdb, laneScope }).next(p.id, 'dev', { runId: run.id }).task?.id).toBe(sub.id);
  });

  it('after an idle gap the first dev run makes no test due: the other streams start (VM-771)', async () => {
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_every_runs: null, test_max_hours: 2, test_review_threshold: 99 },
    });
    // The last test ran 5 h ago; nothing since. The owner starts a main-stream dev run.
    const test = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'test',
      node_id: mdb.repos.nodes.list()[0]!.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    mdb.repos.runs.update(test.id, {
      status: 'succeeded',
      started_at: new Date(now - 5 * HOUR).toISOString(),
      ended_at: new Date(now - 4.5 * HOUR).toISOString(),
    } as never);
    const dev = await runs.start(p, { mode: 'dev' }, 'owner', { lane: null });
    mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now).toISOString() } as never);
    const s = laneScheduler();
    const pass = await s.tick();
    expect(pass.started.map((x) => x.mode)).toEqual(['dev', 'dev']);
    const st = s.status().projects.find((x) => x.slug === 'lanes')!;
    expect(st.streams!.map((x) => [x.stream, x.state])).toEqual([
      ['A', 'running'],
      ['B', 'running'],
      // dev_runs 3: the main stream is the auto stream (VM-1644), full now.
      ['auto', 'running'],
      ['auto', 'waiting'],
    ]);
    expect(st.streams![3]!.reason).toBe('workflow.max_dev_runs reached (3 dev runs)');
    expect(JSON.stringify(st)).not.toContain('a test is due');
  });

  it('status shows each stream and why it waits; a lane refused for a node run limit raises an item (VM-184)', async () => {
    // A second node would take the lanes; only `small` (max_runs 1) is connected.
    connected.clear();
    node('small', 1);
    const raised: string[] = [];
    const s = scheduler({
      lanes: {
        open: (id) => lanes.openLanes(id),
        hasDevWork: (id, lane) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane }).task !== null,
        whyIdle: (id, lane) =>
          new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane, explain: true }).reason ?? null,
      },
      stuck: { raise: (_p, reason) => raised.push(reason), resolve: () => {} },
    });
    // The owner started a main-stream dev run; lane B has nothing (its task is done).
    await runs.start(p, { mode: 'dev' }, 'owner', { lane: null });
    mdb.repos.tasks.update(tasks.node!, { status: 'done' } as never);
    const first = await s.tick();
    expect(first.started).toHaveLength(0);
    const entry = () => s.status().projects.find((x) => x.slug === 'lanes')!;
    expect(entry().state).toBe('running');
    const streams = entry().streams!;
    expect(streams.map((x) => [x.stream, x.state])).toEqual([
      ['A', 'waiting'],
      ['B', 'idle'],
      ['auto', 'running'],
      ['auto', 'waiting'],
    ]);
    expect(streams[3]!.reason).toBe('a queued auto run picks its task first');
    expect(streams[0]!.reason).toMatch(/^cannot start: .*small: at its run limit \(capacity\.max_runs 1\)/);
    expect(streams[1]!.reason).toMatch(/^no ready dev task in this lane/);
    expect(streams[2]!.reason).toMatch(/^dev run [0-9A-Z]{6}$/);
    // Owner-fixable while the lane waits: one inbox item after the stuck delay.
    expect(raised).toHaveLength(0);
    now += 11 * 60_000;
    await s.tick();
    expect(raised).toEqual([expect.stringMatching(/capacity\.max_runs 1/)]);
    await s.tick();
    expect(raised).toHaveLength(1);
  });

  it('status explains a waiting merge and test (parallel, VM-506, VM-1786): only merges in flight hold them', async () => {
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    let merging = false;
    const s = scheduler({
      merging: () => merging,
      lanes: {
        open: (id) => lanes.openLanes(id),
        hasDevWork: () => false,
      },
    });
    // A running test session holds no merge back (parallel mode): the merge run starts beside it.
    const test = await runs.start(p, { mode: 'test' }, 'owner');
    mdb.repos.tasks.create({ project_id: p.id, title: 'merge it', type: 'merge', status: 'ready' } as never);
    expect(s.status().projects.find((x) => x.slug === 'lanes')!.waits).toBeUndefined();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    for (const r of active()) runs.end(r, 'succeeded', 'done', 'test');
    expect(test.mode).toBe('test');
    // A merge of the ended run is in flight: merge and the due test both wait, and the status says why.
    merging = true;
    mdb.repos.tasks.create({ project_id: p.id, title: 'r', status: 'review' } as never);
    const st = s.status().projects.find((x) => x.slug === 'lanes')!;
    expect(st.state).toBe('waiting');
    expect(st.waits).toEqual([
      'merge waits: merges of ended runs are in flight',
      'test waits: merges of ended runs are in flight',
    ]);
    expect((await s.tick()).started).toHaveLength(0);
    merging = false;
    expect(s.status().projects.find((x) => x.slug === 'lanes')!.state).toBe('ready');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge', 'test']);
  });

  it('direct (VM-1785): the test phase waits until the dev phase ends and its dev runs are done, then runs alone', async () => {
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_review_threshold: 2 },
    });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 } } } as never);
    expect((await laneScheduler().tick()).started).toHaveLength(3);
    // The runs started (only started runs count for the alternation).
    for (const r of active())
      mdb.repos.runs.update(r.id, { status: 'running', started_at: new Date(now).toISOString() });
    // Two dev runs end with two tasks in review and no dev task is left: the dev phase is over, but its third dev run
    // still works, so nothing starts (no test beside it).
    const [first, second] = active();
    runs.end(first!, 'succeeded', 'done', 'test');
    runs.end(second!, 'succeeded', 'done', 'test');
    for (const t of mdb.repos.tasks.list(p.id)) mdb.repos.tasks.update(t.id, { status: 'done' } as never);
    for (const title of ['r1', 'r2']) mdb.repos.tasks.create({ project_id: p.id, title, status: 'review' } as never);
    expect((await laneScheduler().tick()).started).toHaveLength(0);
    runs.end(active()[0]!, 'succeeded', 'done', 'test');
    const pass = await laneScheduler().tick();
    expect(pass.started.map((s) => s.mode)).toEqual(['test']);
    expect(active()).toHaveLength(1);
    expect(active()[0]).toMatchObject({ mode: 'test', lane_id: null });
    // While it runs, no dev lane starts.
    expect((await laneScheduler().tick()).started).toHaveLength(0);
  });

  describe('a full work cycle starts no dev run (VM-1873)', () => {
    const GATE = 'work cycle full: the dev phase is over (5 h, cycle.max_hours 4), waits for the merge and test pass';
    let full: boolean;
    beforeEach(() => {
      full = true;
    });
    const gated = (over: Partial<SchedulerOptions> = {}) =>
      scheduler({
        cycleFull: () => (full ? GATE : null),
        lanes: {
          open: (id) => lanes.openLanes(id),
          hasDevWork: (id, lane) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane }).task !== null,
        },
        ...over,
      });
    const devStarted = (pass: { started: { mode: string }[] }) => pass.started.filter((x) => x.mode === 'dev');
    const streamsOf = (s: Scheduler) =>
      s
        .status()
        .projects.find((x) => x.slug === 'lanes')!
        .streams!.map((x) => [x.stream, x.state, x.reason]);
    const direct = () =>
      mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 } } } as never);

    it('parallel path: lanes and the auto stream wait with the reason; dev runs start once the cycle is freed', async () => {
      const s = gated();
      const pass = await s.tick();
      expect(devStarted(pass)).toHaveLength(0);
      expect(pass.refused).toContainEqual({ project: 'lanes', reason: GATE });
      expect(streamsOf(s)).toEqual([
        ['A', 'waiting', GATE],
        ['B', 'waiting', GATE],
        ['auto', 'waiting', GATE],
      ]);
      full = false;
      expect(devStarted(await s.tick())).toHaveLength(3);
    });

    it('direct path: no dev phase start while the cycle is full; the project waits with the reason', async () => {
      direct();
      const s = gated();
      expect(devStarted(await s.tick())).toHaveLength(0);
      const entry = s.status().projects.find((x) => x.slug === 'lanes')!;
      expect(entry).toMatchObject({ state: 'waiting', reason: GATE });
      expect(streamsOf(s).map((x) => x[2])).toEqual([GATE, GATE, GATE]);
      full = false;
      expect(devStarted(await s.tick())).toHaveLength(3);
    });

    it('lane path (a dev choice without a phase): neither lanes nor the main stream start', async () => {
      direct();
      const s = gated({ selectMode: () => ({ mode: 'dev', reason: 'dev task ready' }) });
      expect(devStarted(await s.tick())).toHaveLength(0);
      full = false;
      expect(devStarted(await s.tick())).toHaveLength(3);
    });

    it('main stream path (no lanes, one stream): the plain start is held too', async () => {
      direct();
      const s = gated({
        lanes: undefined,
        selectMode: () => ({ mode: 'dev', reason: 'dev task ready' }),
      });
      const pass = await s.tick();
      expect(pass.started).toHaveLength(0);
      expect(pass.refused).toContainEqual({ project: 'lanes', reason: GATE });
      full = false;
      expect(devStarted(await s.tick())).toHaveLength(1);
    });

    it("the real gate (`vibem next`'s closed dev phase) holds dev runs until a test pass frees the cycle", async () => {
      mdb.repos.projects.update(p.id, {
        config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 }, cycle: { max_hours: 1 } },
      } as never);
      p = mdb.repos.projects.get(p.id)!;
      const s = gated({
        cycleFull: (pr) => cycleFullReason(mdb.repos, pr, now),
        selectMode: () => ({ mode: 'dev', reason: 'dev task ready' }),
      });
      // A dev phase that started 2 h ago (cycle.max_hours 1) and left a task in review: the dev phase is closed.
      const dev = await runs.start(p, { mode: 'dev' }, 'owner');
      mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now - 2 * HOUR).toISOString() });
      runs.end(mdb.repos.runs.get(dev.id)!, 'succeeded', 'done', 'test');
      mdb.repos.tasks.update(tasks.node!, { status: 'review' } as never);
      const pass = await s.tick();
      expect(devStarted(pass)).toHaveLength(0);
      expect(pass.refused[0]!.reason).toMatch(/^work cycle full: the dev phase is over \(2 h, cycle\.max_hours 1\)/);
      // The test pass ran: a new dev phase may start.
      const test = await runs.start(p, { mode: 'test' }, 'owner');
      mdb.repos.runs.update(test.id, { status: 'running', started_at: new Date(now).toISOString() });
      runs.end(mdb.repos.runs.get(test.id)!, 'succeeded', 'done', 'test');
      mdb.repos.tasks.update(tasks.node!, { status: 'done' } as never);
      expect(devStarted(await s.tick()).length).toBeGreaterThan(0);
    });
  });
});

describe('Scheduler status (task 530)', () => {
  it('explains per project why a run is active, starts next, has no work or waits', async () => {
    node('pi', 5);
    const a = project('a');
    project('b');
    project('idle', { work: false });
    const paused = project('paused');
    mdb.repos.projects.update(paused.id, { status: 'paused' } as never);
    const s = scheduler();
    const before = s.status();
    expect(before).toMatchObject({ enabled: true, setting: 'on', locked_by: null, reason: null });
    const state = (slug: string) => s.status().projects.find((p) => p.slug === slug);
    expect(state('a')).toMatchObject({
      state: 'ready',
      reason: expect.stringMatching(/^dev run starts on the next pass/),
    });
    expect(state('idle')).toMatchObject({ state: 'idle', reason: 'no work in any mode' });
    expect(state('paused')).toMatchObject({
      state: 'waiting',
      reason: 'the project is paused: automatic runs stopped; manual runs and active runs continue',
    });
    await s.tick();
    expect(state('a')).toMatchObject({ state: 'running', reason: 'dev run' });
    expect(a.id).toBe(state('a')!.project_id);
    // The Settings switch off: every waiting project says so, and a pass starts nothing.
    endRun('a');
    setGlobal({ cluster: { scheduler: 'off' } });
    expect(s.status()).toMatchObject({
      enabled: false,
      setting: 'off',
      reason: expect.stringMatching(/scheduler is off/),
    });
    expect(state('a')).toMatchObject({ state: 'waiting', reason: expect.stringMatching(/scheduler is off/) });
    expect(await s.tick()).toMatchObject({ skipped: 'off' });
    // Back on at runtime: the next pass starts again (no restart).
    setGlobal({ cluster: { scheduler: 'on' } });
    expect((await s.tick()).started.map((x) => x.project)).toContain('a');
  });

  it('a running project names what runs once, grouped per mode, without repeating "running" (VM-423)', () => {
    node('pi', 5);
    const a = project('a');
    const run = (mode: string) =>
      mdb.repos.runs.create({
        project_id: a.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      } as never);
    run('dev');
    run('dev');
    const state = () =>
      scheduler()
        .status()
        .projects.find((p) => p.slug === 'a');
    expect(state()).toMatchObject({ state: 'running', reason: '2 dev runs' });
    run('merge');
    expect(state()!.reason.split(', ').sort()).toEqual(['2 dev runs', 'merge run']);
    expect(state()!.reason).not.toMatch(/running/);
  });

  it('an env lock wins over the switch; without nodes the reason says so', async () => {
    project('a');
    const locked = scheduler({ lockedBy: 'VIBEM_SCHEDULER_LOCK' });
    expect(locked.status()).toMatchObject({
      enabled: false,
      setting: 'on',
      locked_by: 'VIBEM_SCHEDULER_LOCK',
      reason: 'locked off by the environment (VIBEM_SCHEDULER_LOCK)',
    });
    node('pi');
    expect(await locked.tick()).toMatchObject({ skipped: 'off', started: [] });
    connected.clear();
    const s = scheduler({ hasNodes: () => connected.size > 0 });
    expect(s.status()).toMatchObject({ enabled: true, reason: 'no node is connected' });
    expect(s.status().projects[0]).toMatchObject({ state: 'waiting', reason: 'no node is connected' });
  });
});

describe('stuck placement (task VM-117)', () => {
  it('owner-fixable refusals for 10 min raise one item; a started run resolves it; transient ones never do', async () => {
    node('pi', 5);
    const a = project('a');
    let refusal: string | null =
      "no node can take the run: pi: run limits above the node's per-run max (cpus 4 CPUs > 3 CPUs)";
    const fake = Object.create(runs) as RunService;
    fake.start = (...args: Parameters<RunService['start']>) =>
      refusal ? Promise.reject(new Error(refusal)) : runs.start(...args);
    const raised: { slug: string; reason: string; since: number }[] = [];
    const resolved: string[] = [];
    const s = scheduler({
      runs: fake,
      stuck: {
        raise: (p, reason, since) => raised.push({ slug: p.slug, reason, since }),
        resolve: (p) => resolved.push(p.slug),
      },
    });
    const start = now;
    await s.tick();
    expect(s.status().projects.find((p) => p.slug === 'a')?.cannot_start).toEqual({
      reason: refusal,
      since: new Date(start).toISOString(),
    });
    now += 9 * 60_000;
    await s.tick();
    expect(raised).toEqual([]);
    now += 2 * 60_000;
    await s.tick();
    await s.tick();
    expect(raised).toEqual([{ slug: 'a', reason: refusal, since: start }]); // exactly one
    refusal = null;
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['a']);
    expect(resolved).toEqual(['a']);
    expect(s.status().projects.find((p) => p.project_id === a.id)?.cannot_start).toBeUndefined();

    // A busy cluster is not the owner's to fix: no item however long it lasts.
    endRun('a');
    refusal =
      'no node can take the run: pi: not enough allocatable resources (cpus: 4 CPUs requested by 2 active runs)';
    await s.tick();
    now += 60 * 60_000;
    await s.tick();
    expect(raised).toHaveLength(1);
  });
});

describe('usage-limit waits are not stuck placement (VM-446)', () => {
  const limited = 'claude-a limited until 2026-12-02T09:00:00.000Z, claude-b limited until 2026-12-02T10:00:00.000Z';

  it('classifies refusals: limit-only waits are not owner-fixable; logged-out, invalid or unexplained ones are', () => {
    // The owner's case: one node refuses the mode, the other has only limited accounts.
    const night =
      'no node can take the run: master: dev runs not allowed (node setting runtime.allowed_modes); ' +
      `steamdeck: no usable claude account (${limited})`;
    expect(ownerFixable(night)).toBe(false);
    expect(
      ownerFixable(
        `no node can take the run: pi: no usable claude account (claude-a limited until 2026-12-06T09:00:00.000Z (provider window at 100%))`,
      ),
    ).toBe(false);
    expect(
      ownerFixable(
        'no node can take the run: pi: no usable claude account (design runs use only claude-b (limits.accounts.design): claude-b limited until 2026-12-02T09:00:00.000Z)',
      ),
    ).toBe(false);
    // An account that needs the owner: still fixable, also beside a limited one and an allowed_modes refusal.
    expect(
      ownerFixable(
        `no node can take the run: pi: no usable claude account (claude-a limited until 2026-12-02T09:00:00.000Z, claude-b invalid)`,
      ),
    ).toBe(true);
    expect(
      ownerFixable(
        'no node can take the run: master: dev runs not allowed (node setting runtime.allowed_modes); pi: no usable claude account (claude-a disabled)',
      ),
    ).toBe(true);
    expect(
      ownerFixable(
        'no node can take the run: pi: no usable claude account (claude-a not usable on this node or project)',
      ),
    ).toBe(true);
    expect(ownerFixable('no node can take the run: pi: no usable claude account')).toBe(true);
    // Mixed: one node limit-only, the other a per-run max → fixable.
    expect(
      ownerFixable(
        `no node can take the run: a: no usable claude account (${limited}); b: run limits above the node's per-run max (cpus 4 > 3)`,
      ),
    ).toBe(true);
  });

  it('a limit-only refusal for an hour raises no urgent item beside the open limit-wait item; a logged-out account does', async () => {
    node('pi', 5);
    project('a');
    const health = new HealthItems({ repos: mdb.repos, now: () => now });
    health.raise({
      key: 'limit-wait:a:claude',
      title: 'Runs of a wait for claude usage limits',
      context: 'every claude account hit its usage limit',
      urgency: 'low',
    });
    let refusal = `no node can take the run: pi: no usable claude account (${limited})`;
    const fake = Object.create(runs) as RunService;
    fake.start = () => Promise.reject(new Error(refusal));
    const raised: string[] = [];
    const s = scheduler({ runs: fake, stuck: { raise: (_p, reason) => raised.push(reason), resolve: () => {} } });
    await s.tick();
    now += 60 * 60_000;
    await s.tick();
    expect(raised).toEqual([]);
    expect(s.status().projects.find((p) => p.slug === 'a')?.cannot_start).toBeUndefined();
    // The account is logged out instead: urgent after the stuck delay.
    refusal =
      'no node can take the run: pi: no usable claude account (claude-a invalid, claude-b limited until 2026-12-02T10:00:00.000Z)';
    await s.tick();
    now += 11 * 60_000;
    await s.tick();
    expect(raised).toEqual([refusal]);
  });
});

describe('GPU requests in placement (VM-271)', () => {
  const GPU = (index: number, vram_mb: number) => ({
    kind: 'gpu' as const,
    match: { vendor: '10de', product: '2786', path: `0000:0${index + 1}:00.0` },
    name: `NVIDIA ${index}`,
    dev_path: `/dev/dri/renderD${128 + index}`,
    gpu: { vendor: 'nvidia' as const, model: 'RTX', vram_mb, driver: '550', index, unavailable: null },
  });

  it('runs asking for GPUs go to a node that can give them; the refusal says why per node', async () => {
    node('pi', 5);
    const x86 = node('x86', 5);
    const devices = new DeviceService({
      repos: mdb.repos,
      runActive: (id) => mdb.repos.runs.get(id)?.ended_at == null,
    });
    devices.sync(x86.id, [GPU(0, 12282)]);
    const g = mdb.repos.devices.list(x86.id)[0]!;
    const p = project('ml', { work: false });
    const task = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'train',
      requirements: { gpu: { count: 1, vendor: 'nvidia', min_vram_mb: 8000 } },
    } as never);
    // Not allowed for the project yet: no node can take it.
    await expect(runs.start(p, { task: task.key }, 'owner')).rejects.toMatchObject({
      details: {
        reason: 'no_placement',
        nodes: [
          'pi: gpu: needs 1 nvidia GPU with ≥ 8000 MB VRAM: the node has no GPU',
          'x86: gpu: needs 1 nvidia GPU with ≥ 8000 MB VRAM: 1 of 1 GPU not allowed for this project',
        ],
      },
    });
    mdb.repos.devices.update(g.id, { expose: true, all_projects: true });
    const first = await runs.start(p, { task: task.key }, 'owner');
    expect(first.node_id).toBe(x86.id);
    expect(first.resources?.gpu).toEqual({ count: 1, vendor: 'nvidia', min_vram_mb: 8000 });
    // Dispatch locks the exclusive GPU: the next run has nowhere to go.
    // A second GPU job can share the device, but cannot take the first run's task (VM-2021).
    const second = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'second training job',
      requirements: task.requirements,
    } as never);
    devices.acquireGpus(first.id, x86.id, first.resources!.gpu, p.id);
    await expect(runs.start(p, { task: second.key }, 'owner')).rejects.toMatchObject({
      details: {
        nodes: [
          expect.any(String),
          `x86: gpu: needs 1 nvidia GPU with ≥ 8000 MB VRAM: none free (gpu0 in use by run ${first.id})`,
        ],
      },
    });
    // Shared by two: it fits again.
    mdb.repos.devices.update(g.id, {
      share: 'shared',
      max_shared_runs: 2,
      lock_run_id: null,
      shared_run_ids: [first.id],
    });
    expect((await runs.start(p, { task: second.key }, 'owner')).node_id).toBe(x86.id);
    // A run without a GPU request goes anywhere and records none.
    const plain = await runs.start(p, { node: 'pi' }, 'owner');
    expect(plain.resources?.gpu).toBeUndefined();
  });

  it('GPU tasks wait for a free GPU; the scheduler starts the run for them on the GPU node (VM-435)', async () => {
    node('pi', 5);
    const x86 = node('x86', 5);
    const devices = new DeviceService({
      repos: mdb.repos,
      runActive: (id) => mdb.repos.runs.get(id)?.ended_at == null,
    });
    devices.sync(x86.id, [GPU(0, 12282)]);
    const g = mdb.repos.devices.list(x86.id)[0]!;
    const p = project('ml', { work: false });
    const gpuTask = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'train',
      priority: 0,
      requirements: { gpu: { count: 1, vendor: 'nvidia', min_vram_mb: 8000 } },
    } as never);
    const tasks = new TaskService({ db: mdb });
    const s = scheduler({
      deviceTask: (pr, lane, mode) => deviceTaskFor(new TaskService({ db: mdb }), pr.id, lane, mode),
    });

    // Not exposed yet: no node can give it, so there is no work and nothing starts.
    expect(tasks.next(p.id, 'dev').task).toBeNull();
    expect((await s.tick()).started).toEqual([]);
    expect(mdb.repos.runs.list()).toHaveLength(0);

    // Exposed (a device.updated): the next pass starts a run for exactly that task, on x86, with the GPU request.
    mdb.repos.devices.update(g.id, { expose: true, all_projects: true });
    const pass = await s.tick();
    expect(pass.started).toHaveLength(1);
    const run = mdb.repos.runs.get(pass.started[0]!.run)!;
    expect(run.task_ids).toEqual([gpuTask.id]);
    expect(run.node_id).toBe(x86.id);
    expect(run.resources?.gpu).toEqual({ count: 1, vendor: 'nvidia', min_vram_mb: 8000 });
    expect(tasks.next(p.id, 'dev', { runId: run.id }).task?.id).toBe(gpuTask.id);

    // Dispatch locks the exclusive GPU: a second GPU task waits while the first run holds it.
    devices.acquireGpus(run.id, x86.id, run.resources!.gpu, p.id);
    const second = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'evaluate',
      priority: 0,
      requirements: { gpu: { count: 1, vendor: 'nvidia' } },
    } as never);
    const plain = mdb.repos.tasks.create({ project_id: p.id, title: 'docs', priority: 3 } as never);
    expect(tasks.next(p.id, 'dev').task?.id).toBe(plain.id);
    // A run started without a GPU never takes a GPU task (its container has none) ...
    const other = await runs.start(p, { node: 'pi' }, 'owner');
    expect(tasks.next(p.id, 'dev', { runId: other.id }).task?.id).toBe(plain.id);
    // ... while the GPU run's GPU covers the second task: it may take it after its own.
    mdb.repos.tasks.update(gpuTask.id, { status: 'review' } as never);
    expect(tasks.next(p.id, 'dev', { runId: run.id }).task?.id).toBe(second.id);
    // A task asking for more than the run has (two GPUs, other vendor, more VRAM) is skipped.
    mdb.repos.tasks.update(second.id, { requirements: { gpu: { count: 1, min_vram_mb: 16000 } } } as never);
    expect(tasks.next(p.id, 'dev', { runId: run.id }).task?.id).toBe(plain.id);

    // The GPU run ends (run.exit → run.ended): the GPU is free again, the waiting task counts.
    mdb.repos.tasks.update(second.id, { requirements: { gpu: { count: 1, vendor: 'nvidia' } } } as never);
    expect(tasks.next(p.id, 'dev').task?.id).toBe(plain.id);
    mdb.repos.runs.update(run.id, { status: 'succeeded', ended_at: new Date(now).toISOString() } as never);
    expect(tasks.next(p.id, 'dev').task?.id).toBe(second.id);
  });

  it('the config resources.limits.gpu applies to work runs without a task requirement', async () => {
    node('pi', 5);
    const p = project('cfg', { work: false });
    mdb.repos.projects.update(p.id, { config_overrides: { resources: { limits: { gpu: { count: 1 } } } } } as never);
    const fresh = mdb.repos.projects.get(p.id)!;
    await expect(runs.start(fresh, {}, 'owner')).rejects.toMatchObject({
      details: { nodes: ['pi: gpu: needs 1 GPU: the node has no GPU'] },
    });
  });
});

describe('node mount sources in placement (VM-226)', () => {
  const DATA = { id: 'm1', source: '/srv/datasets', target: '/data', mode: 'ro' as const, scope: {}, required: true };
  const report = (nodeId: string, present: boolean) =>
    mdb.repos.nodes.update(nodeId, {
      last_heartbeat: {
        at: new Date(now).toISOString(),
        mount_sources: [
          { source: DATA.source, present, problem: present ? null : `source ${DATA.source} is missing on this node` },
        ],
      },
    } as never);

  it('a node that reported a required mount missing is skipped; the run goes to the other node', async () => {
    const a = node('a-box', 5);
    const b = node('b-box', 5);
    mdb.repos.nodes.update(a.id, { mounts: [DATA] } as never);
    report(a.id, false);
    const p = project('hw');
    // a-box would win by name; its missing mount sends the run to b-box.
    const run = await runs.start(p, {}, 'owner');
    expect(run.node_id).toBe(b.id);
    // Present again: a-box takes runs again (it sorts first).
    report(a.id, true);
    expect((await runs.start(p, { node: 'a-box' }, 'owner')).node_id).toBe(a.id);
    // A mount scoped to another project does not concern this one.
    mdb.repos.nodes.update(a.id, { mounts: [{ ...DATA, scope: { projects: ['other'] } }] } as never);
    report(a.id, false);
    expect((await runs.start(p, { node: 'a-box' }, 'owner')).node_id).toBe(a.id);
    // An older node that never reported is not refused.
    mdb.repos.nodes.update(b.id, { mounts: [DATA], last_heartbeat: { at: new Date(now).toISOString() } } as never);
    expect((await runs.start(p, { node: 'b-box' }, 'owner')).node_id).toBe(b.id);
  });

  it('no node has it: nothing starts, the reason names the mount; one health item, resolved once the path is back', async () => {
    const a = node('a-box', 5);
    mdb.repos.nodes.update(a.id, { mounts: [DATA] } as never);
    report(a.id, false);
    project('hw');
    const raised: string[] = [];
    const resolved: string[] = [];
    const s = scheduler({
      stuck: { raise: (_p, reason) => raised.push(reason), resolve: (p) => resolved.push(p.slug) },
    });
    const pass = await s.tick();
    expect(pass.started).toEqual([]);
    expect(pass.refused[0]!.reason).toMatch(
      /a-box: required mount \/srv\/datasets missing \(source \/srv\/datasets is missing on this node\)/,
    );
    expect(mdb.repos.runs.list()).toHaveLength(0);
    now += 11 * 60_000;
    await s.tick();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatch(/required mount \/srv\/datasets/);
    // The node reports the path: the next pass starts the run and resolves the item.
    report(a.id, true);
    expect((await s.tick()).started).toHaveLength(1);
    expect(resolved).toEqual(['hw']);
  });
});

describe('research and design tasks are dev work (VM-1839)', () => {
  const research = (p: Project, title = 'Compare queues') =>
    mdb.repos.tasks.create({ project_id: p.id, title, type: 'research' } as never);

  it('a ready research task starts a dev run in the work slot; no side run beside it', async () => {
    node('pi', 5);
    setGlobal({ cluster: { max_parallel_runs: 1 } });
    const a = project('a', { work: false });
    research(a);
    research(a, 'Second question');
    const s = scheduler();
    expect((await s.tick()).started.map((x) => `${x.project}:${x.mode}`)).toEqual(['a:dev']);
    // The work slot is full; nothing starts beside it although research work is left.
    expect(await s.tick()).toMatchObject({ skipped: 'full', started: [] });
    // No side slot in the status without design variants.
    expect(s.status().projects.find((x) => x.slug === 'a')?.side).toBeUndefined();
  });

  it('a dev run started for a research task uses the model rule of research tasks (VM-262, VM-1840)', async () => {
    node('pi', 5);
    // A stored `modes.research` profile reads as a model rule for dev runs of research tasks (VM-1840).
    setGlobal({ modes: { research: { provider: 'claude', model: 'claude-sonnet-5-6', effort: 'max' } } });
    const a = project('a', { work: false });
    const t = research(a);
    const run = await runs.start(a, { task: t.key }, 'owner');
    expect(run).toMatchObject({ mode: 'dev', model: 'claude-sonnet-5-6', effort: 'max', task_ids: [t.id] });
    // Without that rule the built-in one for research tasks applies.
    setGlobal({});
    const b = project('b', { work: false });
    const u = research(b);
    const plain = await runs.start(b, { task: u.key }, 'owner');
    expect(plain.mode).toBe('dev');
    expect([plain.model, plain.effort]).not.toEqual(['claude-sonnet-5-6', 'max']);
  });
});

describe('admission by real load (VM-1042)', () => {
  it('an overloaded node gets no new run and the status says why; the run starts once the load drops', async () => {
    const pi = node('pi', 5);
    const beat = (load: number, freeMb: number) =>
      mdb.repos.nodes.update(pi.id, {
        last_heartbeat: {
          at: new Date().toISOString(),
          cpus: 8,
          load: [load, load, load],
          ram: { total_mb: 14834, free_mb: freeMb },
        },
      } as never);
    beat(70, 1500);
    project('a');
    const s = scheduler();
    expect((await s.tick()).started).toEqual([]);
    const entry = () => s.status().projects.find((x) => x.slug === 'a')!;
    expect(entry().state).toBe('waiting');
    expect(entry().reason).toContain(
      'dev run cannot start: no node can take the run: pi: overloaded: load 70.0/12, 1500 MB free (max_load_per_core 1.5 × 8 cores)',
    );
    beat(3, 9000);
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['a']);
  });
});

describe('owner-fixable refusals (VM-770)', () => {
  it('ownerFixable counts a mode or runtime a node does not allow', () => {
    expect(
      ownerFixable('no node can take the run: pi: design runs not allowed (node setting runtime.allowed_modes)'),
    ).toBe(true);
    // Nodes without Docker (VM-2705): only while no other node is just busy.
    const noDocker = 'mac: has no Docker (it takes host runtime runs only)';
    expect(ownerFixable(`no node can take the run: ${noDocker}`)).toBe(true);
    expect(ownerFixable(`no node can take the run: ${noDocker}; pi: at its run limit (capacity.max_runs 1)`)).toBe(
      false,
    );
    expect(
      ownerFixable('no node can take the run: pi: runtime host not allowed (node setting runtime.allowed_runtimes)'),
    ).toBe(true);
    expect(ownerFixable('no node can take the run: pi: at its design run limit (max_runs_per_mode.design 1)')).toBe(
      false,
    );
  });
});

describe('design variants (VM-504; dev runs since VM-1839)', () => {
  const variantRuns: SchedulerOptions['variantRuns'] = (p) =>
    mdb.repos.runs
      .list({ project_id: p.id, mode: 'dev' })
      .filter((r) => !r.ended_at && r.task_ids.some((id) => isVariant(mdb.repos.tasks.get(id)!))).length;
  const designVariants: SchedulerOptions['designVariants'] = (p, preview) =>
    new TaskService({ db: mdb }).variantWork(p.id, preview).map(({ task, variant }) => ({ task: task.key, variant }));
  const design = (p: Project, labels: string[] = []) =>
    mdb.repos.tasks.create({ project_id: p.id, title: 'Settings page', type: 'design', labels } as never);

  beforeEach(() => {
    accounts.create(
      { provider: 'claude', name: 'design-claude', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
  });
  /** A node with a Codex login on it (Codex subscriptions log in per node). */
  const nodeWithCodex = (name: string) => {
    const n = node(name, 5);
    accounts.create({ provider: 'codex', name: 'cx', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(accounts.load('cx').id, { nodes: [n.id] });
    return n;
  };

  it('two profiles: the design is split into two variant subtasks, each run with its provider/model/accounts', async () => {
    nodeWithCodex('pi');
    setGlobal({
      task_types: {
        design: {
          concurrency: 2,
          variants: [
            { provider: 'claude', accounts: ['design-claude'] },
            { provider: 'codex', effort: 'high' },
          ],
        },
      },
    });
    const a = project('a', { work: false });
    const parent = design(a);
    const s = scheduler({ variantRuns, designVariants });
    // Read-only status: the pending split counts as design work, nothing is created yet.
    expect(
      s
        .status()
        .projects.find((x) => x.slug === 'a')
        ?.side?.find((x) => x.mode === 'design')?.state,
    ).toBe('ready');
    expect(mdb.repos.tasks.children(parent.id)).toEqual([]);
    const pass = await s.tick();
    expect(pass.refused).toEqual([]);
    expect(pass.started.map((x) => x.mode)).toEqual(['dev', 'dev']);
    const children = mdb.repos.tasks.children(parent.id);
    expect(children.map((c) => c.labels)).toEqual([['design-variant:claude'], ['design-variant:codex']]);
    expect(children[0]!.description).toContain(`docs/design/proposals/${parent.key}/claude/`);
    const started = mdb.repos.runs.list({ project_id: a.id });
    const byTask = (id: string) => started.find((r) => r.task_ids.includes(id))!;
    expect(byTask(children[0]!.id)).toMatchObject({
      provider: 'claude',
      model: 'claude-opus-5-6',
      effort: 'high',
      account_id: accounts.list({ provider: 'claude' }).find((x) => x.name === 'design-claude')!.id,
    });
    expect(byTask(children[1]!.id)).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'high' });
    // No third run: both variants are held by their runs, the parent is a container.
    expect((await s.tick()).started).toEqual([]);
    expect(new TaskService({ db: mdb }).next(a.id, 'dev', { explain: true }).task).toBeNull();
  });

  it('concurrency 1: variants run one after another; a label variants:1 draws the design once', async () => {
    node('pi', 5);
    setGlobal({ modes: { design: { variants: [{ provider: 'claude' }, { provider: 'claude', effort: 'max' }] } } });
    const a = project('a', { work: false });
    const parent = design(a);
    const s = scheduler({ variantRuns, designVariants });
    expect((await s.tick()).started).toHaveLength(1);
    const [first, second] = mdb.repos.tasks.children(parent.id);
    expect(second!.labels).toEqual(['design-variant:claude-2']);
    expect((await s.tick()).started).toEqual([]);
    for (const r of mdb.repos.runs.list({ project_id: a.id })) runs.end(r, 'succeeded', 'done', 'dev');
    mdb.repos.tasks.update(first!.id, { status: 'review' });
    expect((await s.tick()).started).toHaveLength(1);
    expect(mdb.repos.runs.list({ project_id: a.id }).find((r) => r.task_ids.includes(second!.id))).toMatchObject({
      effort: 'max',
    });

    const b = project('b', { work: false });
    const single = design(b, ['variants:1']);
    expect((await s.tick()).started.map((x) => x.project)).toEqual(['b']);
    expect(mdb.repos.tasks.children(single.id)).toEqual([]);
    expect(mdb.repos.runs.list({ project_id: b.id })[0]!.task_ids).toEqual([]);
  });
});

describe('test sessions beside dev (workflow.mode parallel, VM-183, VM-1608, VM-1723)', () => {
  let p: Project;
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const modes = () =>
    active()
      .map((r) => r.mode)
      .sort();
  const concurrent = (on: boolean, extra: object = {}) =>
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_review_threshold: 1 },
      workflow: { mode: on ? 'parallel' : 'direct', max_dev_runs: 1, max_merge_test_runs: 1 },
      ...extra,
    });
  const review = (title: string) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'review' } as never) as { id: string; key: string };

  // Direct mode (VM-1785): a dev phase that began past `cycle.max_hours` (4 h) ago is over, so a test is due even with
  // dev work left.
  const pastDevPhase = async () => {
    const r = await runs.start(p, { mode: 'dev' }, 'owner');
    runs.end(r, 'succeeded', 'done', 'dev');
    mdb.repos.runs.update(r.id, { started_at: new Date(now - 5 * 3_600_000).toISOString() } as never);
  };

  beforeEach(() => {
    node('pi', 8);
    p = project('shop');
  });

  it('off (default): a running test session blocks dev starts, as before', async () => {
    concurrent(false);
    await pastDevPhase();
    review('to verify');
    const s = scheduler();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    // Dev work is ready but the test session runs alone.
    expect((await s.tick()).started).toHaveLength(0);
    expect(modes()).toEqual(['test']);
    expect(s.status().projects[0]!.reason).toBe('test run');
  });

  it('off (default): a due test session waits while merges of ended runs are in flight (VM-1141)', async () => {
    concurrent(false);
    await pastDevPhase();
    review('to verify');
    let merging = true;
    const s = scheduler({ merging: () => merging });
    // The dev run that sent it to review is still being merged: the test session would check out the old main.
    expect((await s.tick()).started).toHaveLength(0);
    expect(s.status().projects[0]!.waits).toContain('test waits: merges of ended runs are in flight');
    merging = false;
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
  });

  it('on: a dev run starts beside a running test session; the status says why both run', async () => {
    concurrent(true);
    review('to verify');
    const s = scheduler();
    const first = await s.tick();
    // The test is due and dev work is ready: both start in one pass.
    expect(first.started.map((x) => x.mode).sort()).toEqual(['dev', 'test']);
    expect(s.status().projects[0]!.reason).toContain('test running beside dev (workflow.mode parallel)');
    // The dev run ends; the test session still runs: the next dev run starts beside it, never a second test.
    runs.end(
      active().find((r) => r.mode === 'dev')!,
      'succeeded',
      'done',
      'test',
    );
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    expect(modes()).toEqual(['dev', 'test']);
    expect((await s.tick()).started).toHaveLength(0);
  });

  it('on: a due test session starts beside a running dev run, not while merges are in flight', async () => {
    concurrent(true);
    let merging = true;
    const s = scheduler({ merging: () => merging });
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    review('reached review');
    // A merge of an ended run is in flight: the test session waits so it starts on a settled merge_to.
    expect((await s.tick()).started).toHaveLength(0);
    merging = false;
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect(modes()).toEqual(['dev', 'test']);
    // Never two test sessions of one project.
    expect((await s.tick()).started).toHaveLength(0);
  });

  it('on: a merge starts beside a running test session and dev run (VM-1786); dev goes on beside it', async () => {
    concurrent(true);
    review('to verify');
    const s = scheduler();
    expect((await s.tick()).started).toHaveLength(2);
    mdb.repos.tasks.create({ project_id: p.id, title: 'merge it', type: 'merge', status: 'ready' } as never);
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    expect(modes()).toEqual(['dev', 'merge', 'test']);
    // The dev run ends: the next one starts beside the merge run and the test session.
    runs.end(
      active().find((r) => r.mode === 'dev')!,
      'succeeded',
      'done',
      'test',
    );
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    // The merge run is queued (it claims its tasks at dispatch): no second merge run for the same task.
    expect((await s.tick()).started).toHaveLength(0);
  });

  it('on, with lanes: lane and main-stream dev runs start beside a running test session', async () => {
    concurrent(true);
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { max_dev_runs: 3 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const lanes = new LaneService({
      db: mdb,
      events,
      config: (project) =>
        resolveConfig({
          global: (mdb.repos.config.get()?.data ?? {}) as ConfigOverrides,
          project: (mdb.repos.projects.get(project.id)?.config_overrides ?? {}) as ConfigOverrides,
        }).config,
    });
    const base = runs as unknown as { opts: Record<string, unknown> };
    base.opts.lanes = {
      load: (pr: Project, ref: string) => lanes.load(pr, ref),
      ofTask: (t: never) => lanes.laneOfTask(t),
    };
    const web = mdb.repos.tasks.create({ project_id: p.id, title: 'web work', status: 'ready' } as never);
    lanes.open(
      p,
      { name: 'Web', tasks: [web.id], owned_paths: ['packages/web/**'], justification: 'disjoint files' },
      { actor: 'owner', kind: 'owner' },
    );
    const laneScope = (projectId: string, lane: string | null) => lanes.scope(projectId, lane);
    const s = scheduler({
      lanes: {
        open: (id) => lanes.openLanes(id),
        hasDevWork: (id, lane) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane }).task !== null,
      },
    });
    // A test session runs already (started by hand).
    await runs.start(p, { mode: 'test' }, 'owner');
    review('to verify');
    const pass = await s.tick();
    expect(pass.started.map((x) => x.mode)).toEqual(['dev', 'dev']);
    expect(
      active()
        .map((r) => `${r.mode}:${r.lane_id ? 'lane' : 'main'}`)
        .sort(),
    ).toEqual(['dev:lane', 'dev:main', 'test:main']);
    // Off again: nothing starts beside the test session.
    for (const r of active().filter((x) => x.mode === 'dev')) runs.end(r, 'succeeded', 'done', 'test');
    concurrent(false);
    expect((await s.tick()).started).toHaveLength(0);
  });

  it('on: the test session takes only tasks in review whose runs ended before it started', async () => {
    concurrent(true);
    const tasks = new TaskService({ db: mdb });
    // Only review tasks here (the project's ready `any` task would be test work too).
    for (const t of mdb.repos.tasks.list(p.id)) mdb.repos.tasks.update(t.id, { status: 'done' } as never);
    // Before the test: one task ready to verify, one still held by a working dev run.
    const merged = review('merged before');
    const dev = await runs.start(p, { mode: 'dev' }, 'owner');
    const held = review('dev run still working');
    mdb.repos.runs.update(dev.id, { task_ids: [held.id] } as never);
    const test = await runs.start(p, { mode: 'test' }, 'owner');
    // After the test started (the repositories' clock steps): the dev run ends, and another task reaches review.
    const after = new Date(Date.parse(test.created_at) + 1).toISOString();
    mdb.repos.runs.update(dev.id, { status: 'succeeded', ended_at: after } as never);
    const later = review('reached review later');
    const picked: string[] = [];
    for (;;) {
      const t = tasks.next(p.id, 'test', { runId: test.id }).task;
      if (!t || picked.includes(t.id)) break;
      picked.push(t.id);
      mdb.repos.tasks.update(t.id, { status: 'done' } as never);
    }
    expect(picked).toEqual([merged.id]);
    // They wait for the next test session (not skipped): it takes both.
    expect(mdb.repos.tasks.get(held.id)!.status).toBe('review');
    mdb.repos.runs.update(test.id, { status: 'succeeded', ended_at: after } as never);
    const next = await runs.start(p, { mode: 'test' }, 'owner');
    const ids = new Set<string>();
    for (let t = tasks.next(p.id, 'test', { runId: next.id }).task; t && !ids.has(t.id);) {
      ids.add(t.id);
      mdb.repos.tasks.update(t.id, { status: 'done' } as never);
      t = tasks.next(p.id, 'test', { runId: next.id }).task;
    }
    expect([...ids].sort()).toEqual([held.id, later.id].sort());
    // Off: a test run takes every task in review.
    concurrent(false);
    const late = review('late');
    expect(tasks.next(p.id, 'test', { runId: test.id }).task?.id).toBe(late.id);
  });
});

describe('parallel test sessions (workflow.max_merge_test_runs, VM-333)', () => {
  let p: Project;
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const tests = () => active().filter((r) => r.mode === 'test');
  const configure = (max: number, extra: object = {}) =>
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_review_threshold: 1 },
      workflow: { mode: 'direct', max_dev_runs: 1, max_merge_test_runs: max },
      ...extra,
    });
  const review = (title: string) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'review' } as never) as { id: string; key: string };
  const sched = (over: Partial<SchedulerOptions> = {}) =>
    scheduler({ testBacklog: (id) => unclaimedReview(mdb.repos, id), ...over });

  beforeEach(() => {
    node('pi', 8);
    p = project('shop', { work: false });
  });

  it('max 1: one test session however long the review queue is (the default is 2 since VM-1723)', async () => {
    setGlobal({
      cluster: { max_parallel_runs: 8 },
      alternation: { test_review_threshold: 1 },
      workflow: { max_merge_test_runs: 1 },
    });
    for (let i = 0; i < 6; i += 1) review(`r${i}`);
    const s = sched();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect((await s.tick()).started).toHaveLength(0);
    expect(s.status().projects[0]).toMatchObject({ reason: 'test run', test_sessions: 1 });
  });

  it('max 2 with >= 4 eligible review tasks starts 2 sessions in one pass; never a third', async () => {
    configure(2);
    for (let i = 0; i < 4; i += 1) review(`r${i}`);
    const s = sched();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test', 'test']);
    expect((await s.tick()).started).toHaveLength(0);
    expect(tests()).toHaveLength(2);
    expect(s.status().projects[0]).toMatchObject({
      state: 'running',
      reason: '2 test sessions',
      test_sessions: 2,
    });
  });

  it('max 3 with too few tasks starts only as many sessions as the queue feeds; more as tasks arrive', async () => {
    configure(3);
    for (let i = 0; i < 3; i += 1) review(`r${i}`);
    const s = sched();
    // 3 tasks: one session (a second needs 2 unclaimed per session).
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect((await s.tick()).started).toHaveLength(0);
    // A fourth task: 4 unclaimed feed two sessions — the second starts beside the first.
    review('r3');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    // Tasks the sessions claimed do not count: 2 claimed, 2 unclaimed + 2 new = 4 < 6 → no third.
    const svc = new TaskService({ db: mdb });
    for (const t of tests()) svc.next(p.id, 'test', { runId: t.id });
    review('r4');
    review('r5');
    expect(unclaimedReview(mdb.repos, p.id)).toBe(4);
    expect((await s.tick()).started).toHaveLength(0);
    review('r6');
    review('r7');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect(tests()).toHaveLength(3);
  });

  it('extra sessions count toward cluster.max_parallel_runs and node caps', async () => {
    configure(4, { cluster: { max_parallel_runs: 2 } });
    for (let i = 0; i < 8; i += 1) review(`r${i}`);
    expect((await sched().tick()).started).toHaveLength(2);
    configure(4);
    const busy = mdb.repos.nodes.list()[0]!;
    mdb.repos.nodes.update(busy.id, { capacity: { ...busy.capacity, max_runs: 3 } } as never);
    const pass = await sched().tick();
    expect(pass.started).toHaveLength(1);
    expect(tests()).toHaveLength(3);
  });

  it('never beside a merge run or while a merge is in flight; exclusive never beside dev', async () => {
    configure(2);
    for (let i = 0; i < 4; i += 1) review(`r${i}`);
    let merging = true;
    const s = sched({ merging: () => merging });
    // A merge in flight: no session starts (VM-1141: it would check out the old merge_to), then both at once.
    expect((await s.tick()).started).toHaveLength(0);
    merging = false;
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test', 'test']);
    // Ready dev work waits: test sessions stay exclusive against dev in workflow.mode direct.
    mdb.repos.tasks.create({ project_id: p.id, title: 'dev work', status: 'ready' } as never);
    expect((await s.tick()).started).toHaveLength(0);
    expect(active().map((r) => r.mode)).toEqual(['test', 'test']);
    // A merge run of the project: in direct mode no test session starts beside it ...
    for (const r of active()) runs.end(r, 'succeeded', 'done', 'test');
    await runs.start(p, { mode: 'merge' }, 'owner');
    expect((await s.tick()).started).toHaveLength(0);
    // ... in parallel mode (VM-1786) both sessions and the dev run start beside it.
    configure(2, { workflow: { mode: 'parallel', max_dev_runs: 1, max_merge_test_runs: 2 } });
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test', 'test', 'dev']);
  });

  it('beside dev: parallel sessions start beside dev, and further ones beside a running session', async () => {
    configure(2, { workflow: { mode: 'parallel', max_dev_runs: 1, max_merge_test_runs: 2 } });
    for (let i = 0; i < 3; i += 1) review(`r${i}`);
    mdb.repos.tasks.create({ project_id: p.id, title: 'dev work', status: 'ready' } as never);
    const s = sched();
    expect((await s.tick()).started.map((x) => x.mode).sort()).toEqual(['dev', 'test']);
    review('r3');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect(s.status().projects[0]!.reason).toBe(
      '2 test sessions, dev run — test running beside dev (workflow.mode parallel)',
    );
  });
});

describe('review task claims of parallel test sessions (VM-333)', () => {
  let p: Project;
  const testRun = () =>
    mdb.repos.runs.create({ project_id: p.id, mode: 'test', provider: 'claude', model: 'm', effort: 'low' } as never);
  const actor = (run: Run) => ({ kind: 'run' as const, actor: `run:${run.id}`, runId: run.id, mode: 'test' as const });

  beforeEach(() => {
    p = project('shop', { work: false });
    setGlobal({ workflow: { max_merge_test_runs: 3 } });
    for (let i = 0; i < 9; i += 1)
      mdb.repos.tasks.create({ project_id: p.id, title: `r${i}`, status: 'review' } as never);
  });

  it('concurrent vibem next calls of three sessions never hand out a task twice', async () => {
    const sessions = [testRun(), testRun(), testRun()];
    const svc = new TaskService({ db: mdb });
    const handed = new Map<string, string>();
    // Every session asks at once, round after round, and verifies what it got.
    for (let round = 0; round < 5; round += 1) {
      const got = await Promise.all(
        sessions.map(async (run) => ({ run, task: svc.next(p.id, 'test', { runId: run.id }).task })),
      );
      for (const { run, task } of got) {
        if (!task) continue;
        expect(handed.get(task.id) ?? run.id).toBe(run.id);
        handed.set(task.id, run.id);
      }
      for (const { run, task } of got) if (task) svc.act(task, 'verify', actor(run));
    }
    expect(handed.size).toBe(9);
    // Each session got a share, and a run holds the tasks it was given.
    for (const run of sessions) expect(mdb.repos.runs.get(run.id)!.task_ids.length).toBe(3);
  });

  it('a task another active session holds cannot be acted on; it is free again when that session ends', () => {
    const [a, b] = [testRun(), testRun()];
    const svc = new TaskService({ db: mdb });
    const task = svc.next(p.id, 'test', { runId: a.id }).task!;
    expect(svc.next(p.id, 'test', { runId: b.id }).task!.id).not.toBe(task.id);
    expect(() => svc.act(mdb.repos.tasks.get(task.id)!, 'verify', actor(b))).toThrow(/taken by test run/);
    // a ends with the task still in review: b may take it.
    mdb.repos.runs.update(a.id, { status: 'failed', ended_at: new Date().toISOString() } as never);
    const ids = new Set<string>();
    for (let t = svc.next(p.id, 'test', { runId: b.id }).task; t && !ids.has(t.id);) {
      ids.add(t.id);
      svc.act(t, 'verify', actor(b));
      t = svc.next(p.id, 'test', { runId: b.id }).task;
    }
    expect(ids.has(task.id)).toBe(true);
  });

  it('every review task claimed by other sessions: next returns nothing, never ready work (VM-467)', () => {
    mdb.repos.tasks.create({
      project_id: p.id,
      title: 'feature',
      type: 'feature',
      priority: 0,
      status: 'ready',
    } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'bug', type: 'bug', priority: 0, status: 'ready' } as never);
    mdb.repos.tasks.create({ project_id: p.id, title: 'check', type: 'test', mode: 'test', status: 'ready' } as never);
    const [a, b] = [testRun(), testRun()];
    const svc = new TaskService({ db: mdb });
    // a holds the whole queue of nine; b gets nothing — not the ready tasks.
    const queue = mdb.repos.tasks.list(p.id, { status: 'review' });
    expect(queue).toHaveLength(9);
    mdb.repos.runs.update(a.id, { task_ids: queue.map((t) => t.id) } as never);
    expect(svc.next(p.id, 'test', { runId: b.id }).task).toBeNull();
    // a can finish every task it is handed (verify from review), then it gets nothing either.
    let handed = 0;
    for (let t = svc.next(p.id, 'test', { runId: a.id }).task; t; t = svc.next(p.id, 'test', { runId: a.id }).task) {
      expect(t.status).toBe('review');
      svc.act(t, 'verify', actor(a));
      handed += 1;
    }
    expect(handed).toBe(9);
    expect(mdb.repos.tasks.list(p.id, { status: 'ready' })).toHaveLength(3);
    expect(svc.next(p.id, 'test', { runId: b.id }).task).toBeNull();
  });

  it('max_merge_test_runs 1: next still claims, a second test run never gets the same task (VM-1772)', () => {
    setGlobal({ workflow: { max_merge_test_runs: 1 } });
    const [a, b] = [testRun(), testRun()];
    const svc = new TaskService({ db: mdb });
    const first = svc.next(p.id, 'test', { runId: a.id }).task!;
    expect(mdb.repos.runs.get(a.id)!.task_ids).toEqual([first.id]);
    expect(svc.next(p.id, 'test', { runId: b.id }).task!.id).not.toBe(first.id);
  });
});

describe('merge runs and in-flight merges (VM-195)', () => {
  it('a merge run waits while merges are in flight; once its task is in review no second merge run starts', async () => {
    node('pi', 4);
    const p = project('shop', { work: false });
    setGlobal({ cluster: { max_parallel_runs: 4 }, alternation: { test_review_threshold: 99 } });
    const task = mdb.repos.tasks.create({
      project_id: p.id,
      title: 'Merge vibem/run-X into main (workspace)',
      type: 'merge',
      priority: 0,
      status: 'ready',
    } as never);
    let merging = false;
    const s = scheduler({ merging: () => merging });
    const first = await s.tick();
    expect(first.started.map((x) => x.mode)).toEqual(['merge']);
    // The merge run ends; its branch is still being merged (the task went back to ready when the run ended).
    const run = mdb.repos.runs.list({ project_id: p.id })[0]!;
    runs.end(run, 'succeeded', 'done', 'test');
    merging = true;
    expect((await s.tick()).started).toHaveLength(0);
    // The merge settled the task (its branch is in main): review — no merge run, only the test run verifies it.
    mdb.repos.tasks.update(task.id, { status: 'review' } as never);
    merging = false;
    const after = await s.tick();
    expect(after.started.map((x) => x.mode)).not.toContain('merge');
    expect(mdb.repos.runs.list({ project_id: p.id, mode: 'merge' })).toHaveLength(1);
  });

  it('a merge task filed while a merge run is active starts no second merge run (VM-327)', async () => {
    node('pi', 4);
    const p = project('shop', { work: false });
    setGlobal({ cluster: { max_parallel_runs: 4 }, alternation: { test_review_threshold: 99 } });
    const merge = (r: string) =>
      mdb.repos.tasks.create({
        project_id: p.id,
        title: `Merge vibem/run-${r} into main (workspace)`,
        type: 'merge',
        priority: 0,
        status: 'ready',
      } as never);
    const a = merge('A');
    const s = scheduler();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    await new Promise((r) => setTimeout(r, 5)); // filed strictly after the run was queued
    const b = merge('B');
    expect((await s.tick()).started).toHaveLength(0);
    expect(mdb.repos.runs.list({ project_id: p.id, mode: 'merge' })).toHaveLength(1);
    // VM-787: the active run cannot read B's branch (set up before B existed), so it does not take B ...
    const run = mdb.repos.runs.list({ project_id: p.id, mode: 'merge' })[0]!;
    const svc = new TaskService({ db: mdb });
    expect(svc.next(p.id, 'merge', { runId: run.id }).task?.id).toBe(a.id);
    mdb.repos.tasks.update(a.id, { status: 'review' } as never);
    expect(svc.next(p.id, 'merge', { runId: run.id }).task).toBeNull();
    // ... and B gets a merge run of its own once that run ended, without an inbox item.
    runs.end(mdb.repos.runs.get(run.id)!, 'succeeded', 'done', 'test');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    const second = mdb.repos.runs.list({ project_id: p.id, mode: 'merge' }).find((r) => r.id !== run.id)!;
    expect(svc.next(p.id, 'merge', { runId: second.id }).task?.id).toBe(b.id);
    expect(mdb.repos.inbox.list({ project_id: p.id })).toHaveLength(0);
  });
});

describe('automatic parallelism: the auto stream (VM-1644, proposal VM-1592 §4.2)', () => {
  let p: Project;
  const service = () => new TaskService({ db: mdb });
  const autoScheduler = () =>
    scheduler({
      lanes: {
        open: () => [],
        hasDevWork: (id, lane) => service().next(id, 'dev', { lane }).task !== null,
        whyIdle: (id, lane) => service().next(id, 'dev', { lane, explain: true }).reason ?? null,
      },
    });
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  /** What dispatch does (VM-1606): a queued dev run's first task is chosen by `tasks/next` and started. */
  const dispatch = () => {
    for (const r of active().filter((x) => x.mode === 'dev' && x.task_ids.length === 0)) {
      const t = service().next(p.id, 'dev', { runId: r.id }).task;
      if (!t) continue;
      mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
      mdb.repos.runs.update(r.id, { task_ids: [t.id], status: 'running' } as never);
    }
  };
  const held = () =>
    active()
      .flatMap((r) => r.task_ids)
      .map((id) => mdb.repos.tasks.get(id)!.title)
      .sort();
  const add = (title: string, priority: number, extra: object = {}) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', priority, ...extra } as never);

  beforeEach(() => {
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    p = project('auto', { work: false });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
  });

  it('A and B (disjoint) run in parallel; C (overlaps A) waits until A left in progress', async () => {
    const a = add('A web board', 0, { paths: ['packages/web/src/pages/board/**'] });
    add('C board scroller in packages/web/src/pages/board/BoardPage.tsx', 1);
    add('B cli', 2, { paths: ['packages/cli/**'] });
    const s = autoScheduler();
    // One new auto run per pass: a queued run reserves the next task until dispatch started it.
    expect((await s.tick()).started).toHaveLength(1);
    expect((await s.tick()).started).toHaveLength(0);
    dispatch();
    expect(held()).toEqual(['A web board']);
    expect((await s.tick()).started).toHaveLength(1);
    dispatch();
    expect(held()).toEqual(['A web board', 'B cli']);
    // C overlaps A: nothing more starts though dev_runs has room, and the status says why.
    expect((await s.tick()).started).toHaveLength(0);
    const auto = s.status().projects.find((x) => x.slug === 'auto')!.streams!;
    expect(auto.map((x) => [x.stream, x.state])).toEqual([
      ['auto', 'running'],
      ['auto', 'running'],
      ['auto', 'idle'],
    ]);
    expect(auto[2]!.reason).toContain(`overlaps ${a.key} in progress (packages/web/src/pages/**`);
    // A is merged and in review (per-task merge, VM-1603): C may start now.
    mdb.repos.tasks.update(a.id, { status: 'review' } as never);
    const first = active().find((r) => r.task_ids.includes(a.id))!;
    runs.end(first, 'succeeded', 'done', 'test');
    // A test session for A starts beside dev (workflow.mode parallel) and one more auto run.
    expect((await s.tick()).started.map((x) => x.mode).sort()).toEqual(['dev', 'test']);
    dispatch();
    expect(held()).toEqual(['B cli', 'C board scroller in packages/web/src/pages/board/BoardPage.tsx']);
  });

  it('dev_runs 1 keeps one stream: no second dev run beside a busy one', async () => {
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 1 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
    add('A', 0, { paths: ['packages/web/**'] });
    add('B', 1, { paths: ['packages/cli/**'] });
    const s = autoScheduler();
    expect((await s.tick()).started).toHaveLength(1);
    dispatch();
    expect((await s.tick()).started).toHaveLength(0);
  });
});

describe('workflow.mode parallel: dev, merge and test at once up to their limits (VM-1786)', () => {
  let p: Project;
  const service = () => new TaskService({ db: mdb });
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const count = (mode: string) => active().filter((r) => r.mode === mode).length;
  const add = (title: string, extra: object = {}) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', ...extra } as never);
  const merge = (r: string) => add(`Merge vibem/run-${r} into main (workspace)`, { type: 'merge' });
  /** What dispatch does: a queued run claims its first task (a merge run every ready merge task, VM-327). */
  const dispatch = () => {
    for (const r of active().filter((x) => x.task_ids.length === 0 && x.mode !== 'test')) {
      const svc = service();
      const ids: string[] = [];
      for (let t = svc.next(p.id, r.mode as 'dev' | 'merge', { runId: r.id }).task; t;) {
        mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
        ids.push(t.id);
        t = r.mode === 'merge' ? service().next(p.id, 'merge', { runId: r.id }).task : null;
        if (t && ids.includes(t.id)) break;
      }
      mdb.repos.runs.update(r.id, { task_ids: ids, status: 'running' } as never);
    }
  };
  const sched = () =>
    scheduler({
      testBacklog: (id) => unclaimedReview(mdb.repos, id),
      lanes: {
        open: () => [],
        hasDevWork: (id, lane) => service().next(id, 'dev', { lane }).task !== null,
      },
    });

  beforeEach(() => {
    node('pi', 16);
    setGlobal({ cluster: { max_parallel_runs: 16 } });
    p = project('par', { work: false });
    mdb.repos.projects.update(p.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 2, max_merge_test_runs: 2 } },
    } as never);
    p = mdb.repos.projects.get(p.id)!;
  });

  it('every mode starts as soon as its work is ready, each up to its limit; nothing waits for a cycle', async () => {
    merge('A');
    for (let i = 0; i < 6; i += 1)
      mdb.repos.tasks.create({ project_id: p.id, title: `r${i}`, status: 'review' } as never);
    add('dev 1', { paths: ['packages/web/**'] });
    add('dev 2', { paths: ['packages/cli/**'] });
    add('dev 3', { paths: ['packages/node/**'] });
    const s = sched();
    // One pass: the merge run, two test sessions (6 tasks feed them) and the first dev run.
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge', 'test', 'test', 'dev']);
    // Queued runs claim their tasks first: nothing is started twice for the same work.
    expect((await s.tick()).started).toHaveLength(0);
    dispatch();
    // A second dev run (max_dev_runs 2), never a third test session (max_merge_test_runs 2).
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    dispatch();
    expect((await s.tick()).started).toHaveLength(0);
    expect([count('dev'), count('merge'), count('test')]).toEqual([2, 1, 2]);
    // A merge task filed after the first merge run took its batch: a second merge run beside it ...
    merge('B');
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    dispatch();
    // ... and no third: the status says why.
    merge('C');
    expect((await s.tick()).started).toHaveLength(0);
    expect(count('merge')).toBe(2);
    const st = s.status().projects.find((x) => x.slug === 'par')!;
    expect(st.waits).toEqual(['merge waits: 2 merge runs active (workflow.max_merge_test_runs 2)']);
    // A merge run ends: the next one starts for C at once, while dev and test go on.
    runs.end(
      active().find((r) => r.mode === 'merge')!,
      'succeeded',
      'done',
      'test',
    );
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['merge']);
    expect([count('dev'), count('merge'), count('test')]).toEqual([2, 2, 2]);
  });

  for (const mode of ['parallel', 'direct'] as const) {
    it(`${mode}: at workflow.max_review_tasks no dev run starts, test runs start at once; below it dev resumes (VM-2126)`, async () => {
      mdb.repos.projects.update(p.id, {
        config_overrides: { workflow: { mode, max_dev_runs: 2, max_merge_test_runs: 2, max_review_tasks: 4 } },
      } as never);
      add('dev 1', { paths: ['packages/web/**'] });
      add('dev 2', { paths: ['packages/cli/**'] });
      const review = Array.from({ length: 4 }, (_, i) =>
        mdb.repos.tasks.create({ project_id: p.id, title: `r${i}`, status: 'review' } as never),
      );
      const s = scheduler({
        testBacklog: (id) => unclaimedReview(mdb.repos, id),
        cycleFull: (pr) => cycleFullReason(mdb.repos, pr, now),
        lanes: { open: () => [], hasDevWork: (id, lane) => service().next(id, 'dev', { lane }).task !== null },
      });
      // A young project (no dev phase, no cycle.max_hours reached): both test sessions at once, no dev run.
      expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test', 'test']);
      expect(count('dev')).toBe(0);
      // Parallel: the status says why no dev run starts beside the tests (direct: the test phase runs alone anyway).
      if (mode === 'parallel') {
        expect(JSON.stringify(s.status().projects.find((x) => x.slug === 'par'))).toContain('4 in review, limit 4');
      }
      // The test sessions verify; the queue drops below the limit: dev resumes (direct: after the test phase).
      for (const t of review.slice(0, 3)) mdb.repos.tasks.update(t.id, { status: 'done' } as never);
      if (mode === 'direct') for (const r of active()) runs.end(r, 'succeeded', 'done', 'test');
      expect((await s.tick()).started.map((x) => x.mode)).toContain('dev');
    });
  }

  it('a task in review gets a test session right away beside busy dev runs (no cycle to fill)', async () => {
    add('dev 1', { paths: ['packages/web/**'] });
    const s = sched();
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['dev']);
    dispatch();
    mdb.repos.tasks.create({ project_id: p.id, title: 'one done', status: 'review' } as never);
    expect((await s.tick()).started.map((x) => x.mode)).toEqual(['test']);
    expect(s.status().projects.find((x) => x.slug === 'par')!.reason).toContain(
      'test running beside dev (workflow.mode parallel)',
    );
  });
});

describe('Scheduler with run profiles (VM-1912): runs never mix profiles, a dedicated run per profile', () => {
  let p: Project;
  const keys: Record<string, string> = {};
  const tasks = () => new TaskService({ db: mdb });
  const profiled = () =>
    scheduler({
      lanes: {
        open: () => [],
        hasDevWork: (id, lane) => tasks().next(id, 'dev', { lane }).task !== null,
      },
      profileTask: (pr, lane, except) => {
        const t = tasks().next(pr.id, 'dev', { lane, profile: { except } }).task;
        const key = t ? runProfileKey(t.run_profile) : null;
        return t && key ? { task: t.key, profile: key } : null;
      },
    });
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const taskOf = (r: Run) => (r.task_ids[0] ? mdb.repos.tasks.get(r.task_ids[0])!.key : null);
  const as = (r: Run) => ({ kind: 'run' as const, actor: `run:${r.id}`, runId: r.id, mode: 'dev' as const });

  beforeEach(() => {
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    accounts.create({ provider: 'claude', name: 'c2', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
    p = project('prof', { work: false });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 } } } as never);
    p = mdb.repos.projects.get(p.id)!;
    const add = (name: string, run_profile: object | null, priority = 2) =>
      (keys[name] = mdb.repos.tasks.create({
        project_id: p.id,
        title: name,
        status: 'ready',
        priority,
        run_profile,
      } as never).key);
    add('plain', null);
    add('pinned', { account: 'c2', allow_fallback: false }, 1);
    add('max-a', { effort: 'max', allow_fallback: false }, 1);
    add('max-b', { effort: 'max', allow_fallback: false });
  });

  it('starts the plain stream and one dedicated run per profile; each run is stamped with its profile', async () => {
    const pass = await profiled().tick();
    expect(pass.started).toHaveLength(3);
    const runsNow = active();
    const plain = runsNow.find((r) => r.task_ids.length === 0)!;
    expect(plain.stamps?.run_profile).toBeUndefined();
    const pinned = runsNow.find((r) => taskOf(r) === keys.pinned)!;
    expect(pinned.stamps?.run_profile).toBe('account=c2 model= effort=');
    expect(pinned.account_id).toBe(accounts.list().find((a) => a.name === 'c2')!.id);
    const max = runsNow.find((r) => taskOf(r) === keys['max-a'])!;
    expect(max).toMatchObject({ effort: 'max' });
    expect(max.stamps?.run_profile).toBe('account= model= effort=max');
    // max-b shares max-a's profile: no second run for it.
    expect(runsNow.some((r) => taskOf(r) === keys['max-b'])).toBe(false);
    // The next pass starts nothing more (every profile has its run; the dev runs are at max_dev_runs anyway).
    expect((await profiled().tick()).started).toHaveLength(0);
  });

  it('vibem next gives a run only tasks of its profile; a run cannot start a task of another profile', async () => {
    await profiled().tick();
    const runsNow = active();
    const plain = runsNow.find((r) => r.task_ids.length === 0)!;
    const max = runsNow.find((r) => taskOf(r) === keys['max-a'])!;
    expect(tasks().next(p.id, 'dev', { runId: plain.id }).task?.key).toBe(keys.plain);
    // max-a done: the max run takes max-b next, never the plain or the pinned task.
    mdb.repos.tasks.update(mdb.repos.tasks.resolve(keys['max-a']!)!.id, { status: 'done' });
    expect(tasks().next(p.id, 'dev', { runId: max.id }).task?.key).toBe(keys['max-b']);
    mdb.repos.tasks.update(mdb.repos.tasks.resolve(keys['max-b']!)!.id, { status: 'done' });
    const why = tasks().next(p.id, 'dev', { runId: max.id, explain: true });
    expect(why.task).toBeNull();
    // The claim: a plain run starting a profiled task, a profiled run a plain one → 409 run_profile_mismatch.
    const refusal = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return err as { details: Record<string, unknown> };
      }
      return null;
    };
    const pinnedTask = mdb.repos.tasks.resolve(keys.pinned!)!;
    const plainTask = mdb.repos.tasks.resolve(keys.plain!)!;
    // The pinned task is held by its queued run: release that run first so only the profile check refuses.
    runs.end(
      active().find((r) => taskOf(r) === keys.pinned)!,
      'succeeded',
      'done',
      'test',
    );
    expect(refusal(() => tasks().act(pinnedTask, 'start', as(plain)))).toMatchObject({
      details: { reason: 'run_profile_mismatch', task_profile: 'account=c2 model= effort=', run_profile: null },
    });
    expect(refusal(() => tasks().act(plainTask, 'start', as(max)))).toMatchObject({
      details: { reason: 'run_profile_mismatch', task_profile: null, run_profile: 'account= model= effort=max' },
    });
    expect(tasks().act(plainTask, 'start', as(plain)).status).toBe('in_progress');
  });

  it('a pinned account that is limited: its task waits with a reason, the other starts go on', async () => {
    const c2 = accounts.list().find((a) => a.name === 'c2')!;
    accounts.recordProviderLimits(c2.id, [
      { name: 'five_hour', utilization: 1, resetsAt: new Date(now + HOUR).toISOString() },
    ]);
    const pass = await profiled().tick();
    expect(pass.started).toHaveLength(2);
    expect(active().some((r) => taskOf(r) === keys.pinned)).toBe(false);
    expect(pass.refused.some((x) => /waits: account c2/.test(x.reason))).toBe(true);
    expect(mdb.repos.tasks.resolve(keys.pinned!)!.run_wait?.reason).toMatch(/account c2 .*cannot take the run/);
    // The plain run does not pick the waiting task up.
    const plain = active().find((r) => r.task_ids.length === 0)!;
    mdb.repos.tasks.update(mdb.repos.tasks.resolve(keys.plain!)!.id, { status: 'done' });
    expect(tasks().next(p.id, 'dev', { runId: plain.id }).task).toBeNull();
  });

  it('a waiting pin leaves its slot to another profile in the same pass (VM-1961)', async () => {
    // One dev run, no plain work: the slot was planned for the first profiled task, whose account is limited.
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 1 } } } as never);
    mdb.repos.tasks.update(mdb.repos.tasks.resolve(keys.plain!)!.id, { status: 'done' });
    const c2 = accounts.list().find((a) => a.name === 'c2')!;
    accounts.recordProviderLimits(c2.id, [
      { name: 'five_hour', utilization: 1, resetsAt: new Date(now + HOUR).toISOString() },
    ]);
    const pass = await profiled().tick();
    expect(pass.refused.some((x) => /waits: account c2/.test(x.reason))).toBe(true);
    expect(pass.started).toHaveLength(1);
    expect(active().map(taskOf)).toEqual([keys['max-a']]);
    // The slot is taken now: the next pass starts nothing, the pinned task keeps waiting.
    now += 60_000;
    expect((await profiled().tick()).started).toHaveLength(0);
    expect(active().some((r) => taskOf(r) === keys.pinned)).toBe(false);
  });
});

describe('direct mode: the "verify instead" fallback runs alone (VM-2038)', () => {
  // Only a profiled dev task is ready and a task waits in review: dev is chosen, no plain stream can start, so
  // directStarts plans a test session — it must neither get a profile dev run beside it nor start while merges of
  // ended runs are in flight (VM-1141).
  const tasks = () => new TaskService({ db: mdb });
  let merging = false;
  const direct = () =>
    scheduler({
      merging: () => merging,
      lanes: { open: () => [], hasDevWork: (id, lane) => tasks().next(id, 'dev', { lane }).task !== null },
      profileTask: (pr, lane, except) => {
        const t = tasks().next(pr.id, 'dev', { lane, profile: { except } }).task;
        const key = t ? runProfileKey(t.run_profile) : null;
        return t && key ? { task: t.key, profile: key } : null;
      },
    });

  beforeEach(async () => {
    merging = false;
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    const p = project('direct-prof', { work: false });
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode: 'direct', max_dev_runs: 3 } } } as never);
    // The dev phase's run handed a task in and ended; the next ready task wants effort max (a run profile).
    const dev = await runs.start(mdb.repos.projects.get(p.id)!, { mode: 'dev' }, 'owner');
    mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now - 30 * 60_000).toISOString() });
    runs.end(mdb.repos.runs.get(dev.id)!, 'succeeded', 'done', 'test');
    mdb.repos.tasks.create({ project_id: p.id, title: 'handed in', status: 'review' } as never);
    mdb.repos.tasks.create({
      project_id: p.id,
      title: 'hard one',
      status: 'ready',
      run_profile: { effort: 'max', allow_fallback: false },
    } as never);
  });

  it('starts the test session alone, no profile dev run beside it', async () => {
    expect((await direct().tick()).started.map((x) => x.mode)).toEqual(['test']);
  });

  it('starts no test session while merges of ended runs are in flight', async () => {
    merging = true;
    expect((await direct().tick()).started.map((x) => x.mode)).not.toContain('test');
  });
});

describe('limit pacing: one dev run at a time near a window limit, L tasks held (VM-1809)', () => {
  let p: Project;
  const account = () => mdb.repos.accounts.list().find((a) => a.name === 'c')!;
  /** The account's 5 h window started 4 h ago, resets in 1 h, at `utilization`: 0.9 runs out in about 27 minutes. */
  const window = (utilization: number) =>
    mdb.repos.accounts.update(account().id, {
      provider_limits: {
        windows: [
          {
            name: 'five_hour',
            utilization,
            resets_at: new Date(now + HOUR).toISOString(),
            status: null,
            window_minutes: null,
          },
        ],
        updated_at: new Date(now).toISOString(),
      },
    } as never);
  const pacingHold = (id: string) => {
    const project = mdb.repos.projects.get(id)!;
    const cfg = resolveConfig({ project: project.config_overrides as ConfigOverrides }).config;
    return cfg.limits.pacing ? (accounts.pacing(id)?.reason ?? null) : null;
  };
  const service = () => new TaskService({ db: mdb, pacingHold });
  const paced = () =>
    scheduler({
      selectMode: (x, config) => selectMode({ repos: mdb.repos, tasks: service() }, x.id, config, null, now),
      pacing: (x) => accounts.pacing(x.id)?.reason ?? null,
      lanes: {
        open: () => [],
        hasDevWork: (id, lane) => service().next(id, 'dev', { lane }).task !== null,
        whyIdle: (id, lane) => service().next(id, 'dev', { lane, explain: true }).reason ?? null,
      },
    });
  const active = () => mdb.repos.runs.list({ project_id: p.id }).filter((r) => !r.ended_at);
  const dispatch = () => {
    for (const r of active().filter((x) => x.mode === 'dev' && x.task_ids.length === 0)) {
      const t = service().next(p.id, 'dev', { runId: r.id }).task;
      if (!t) continue;
      mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
      mdb.repos.runs.update(r.id, { task_ids: [t.id], status: 'running' } as never);
    }
  };
  const add = (title: string, priority: number, extra: object = {}) =>
    mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', priority, ...extra } as never);
  const configure = (overrides: object) => {
    mdb.repos.projects.update(p.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 }, ...overrides },
    } as never);
    p = mdb.repos.projects.get(p.id)!;
  };

  beforeEach(() => {
    node('pi', 8);
    setGlobal({ cluster: { max_parallel_runs: 8 } });
    p = project('paced', { work: false });
    configure({});
  });

  it('a window forecast to run out before its reset lets one dev run start, not a second', async () => {
    window(0.9);
    add('A', 0, { paths: ['packages/web/**'] });
    add('B', 1, { paths: ['packages/cli/**'] });
    const s = paced();
    expect((await s.tick()).started).toHaveLength(1);
    dispatch();
    const pass = await s.tick();
    expect(pass.started).toHaveLength(0);
    expect(pass.refused.find((r) => r.project === 'paced')?.reason).toMatch(
      /^limit pacing: c 5h window runs out about .*, before its reset at .*: one dev run at a time$/,
    );
  });

  it('a window that lasts until its reset, or limits.pacing off, starts dev runs in parallel as before', async () => {
    window(0.5); // at this pace it runs out 4 h from now, after the reset in 1 h
    add('A', 0, { paths: ['packages/web/**'] });
    add('B', 1, { paths: ['packages/cli/**'] });
    add('C', 2, { paths: ['packages/node/**'] });
    const s = paced();
    expect((await s.tick()).started).toHaveLength(1);
    dispatch();
    expect((await s.tick()).started).toHaveLength(1);
    dispatch();
    window(0.9);
    configure({ limits: { pacing: false } });
    expect((await s.tick()).started).toHaveLength(1);
  });

  it('an L task waits for the reset with the reason; S and M tasks are taken', async () => {
    window(0.9);
    const big = add('big', 0, { size: 'L' });
    add('small', 1, { size: 'S' });
    expect(service().next(p.id, 'dev').task?.title).toBe('small');
    mdb.repos.tasks.update(mdb.repos.tasks.list(p.id).find((t) => t.title === 'small')!.id, {
      status: 'done',
    } as never);
    const none = service().next(p.id, 'dev', { explain: true });
    expect(none.task).toBeNull();
    expect(none.reason).toContain(`${big.key} (size L) waits for the window's reset: limit pacing: c 5h window`);
    // Turned off for the project: the L task is taken.
    configure({ limits: { pacing: false } });
    expect(service().next(p.id, 'dev').task?.key).toBe(big.key);
    // A window with room: taken too.
    configure({});
    window(0.5);
    expect(service().next(p.id, 'dev').task?.key).toBe(big.key);
  });
});

describe('the status names the current reason of a wait (VM-2309)', () => {
  const slot = 'waits for a free slot (max_parallel_runs)';
  const reasonOf = (s: Scheduler, slug: string) => s.status().projects.find((p) => p.slug === slug)!.reason;

  it('a refusal whose cause is gone gives way to the free slot, and is not back when the slot frees', async () => {
    setGlobal({ cluster: { max_parallel_runs: 1 } });
    const pi = node('pi', 8);
    mdb.repos.nodes.update(pi.id, { status: 'cordoned' } as never);
    project('a', { priority: 5 });
    const b = project('b', { priority: 1, work: false });
    const s = scheduler();
    await s.tick();
    expect(reasonOf(s, 'a')).toMatch(/^dev run cannot start: no node can take the run: pi: cordoned/);
    mdb.repos.nodes.update(pi.id, { status: 'ready' } as never);
    mdb.repos.tasks.create({ project_id: b.id, title: 'work' } as never);
    expect((await s.tick()).started.map((r) => r.project)).toEqual(['b']);
    expect(reasonOf(s, 'a')).toBe(`dev run ${slot}`);
    now += 3 * HOUR;
    expect((await s.tick()).skipped).toBe('full');
    expect(reasonOf(s, 'a')).toBe(`dev run ${slot}`);
    endRun('b');
    expect(reasonOf(s, 'a')).toMatch(/^dev run starts on the next pass/);
  });

  it('the same for the project and its lanes with equal priorities', async () => {
    setGlobal({ cluster: { max_parallel_runs: 1 } });
    const pi = node('pi', 8);
    node('box', 8);
    mdb.repos.nodes.update(pi.id, { status: 'cordoned', labels: { site: 'attic' } } as never);
    const a = project('a');
    mdb.repos.projects.update(a.id, {
      config_overrides: {
        workflow: { mode: 'parallel', max_dev_runs: 2 },
        placement: { dev: { require: { site: 'attic' } } },
      },
    } as never);
    project('b');
    const lane = { id: '01MAEX0000000000000000LANE', key: 'web', name: 'Web', project_id: a.id, paused: null } as never;
    const s = scheduler({ lanes: { open: (id) => (id === a.id ? [lane] : []), hasDevWork: () => true } });
    const first = await s.tick();
    expect(first.refused.map((r) => r.project)).toEqual(['a']);
    expect(first.started.map((r) => r.project)).toEqual(['b']);
    mdb.repos.nodes.update(pi.id, { status: 'ready' } as never);
    expect((await s.tick()).skipped).toBe('full');
    const entry = s.status().projects.find((p) => p.slug === 'a')!;
    expect(entry.reason).toBe(`dev run ${slot}`);
    expect(entry.streams?.map((x) => `${x.stream}: ${x.reason}`)).toEqual([`web: ${slot}`, `auto: ${slot}`]);
  });
});
