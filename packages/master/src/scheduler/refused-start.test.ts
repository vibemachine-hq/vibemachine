// One refused start does not end the project's turn in the scheduler's pass (VM-2301): a start can need one node and
// nodes allow or cap modes, so the other lanes, the main stream and the other modes still start; a refused dev start's slot goes
// to the next stream. Real RunService placement, LaneService and scheduler over node records.
import { randomBytes } from 'node:crypto';
import { resolveConfig, type ConfigOverrides, type Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { LaneService } from '../lanes/index.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler, type SchedulerOptions } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let lanes: LaneService;
let now: number;
const boundTo = new Map<string, string>();
const MIN = 60_000;

const node = (name: string, over: Record<string, unknown> = {}) => {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 4 }, ...over } as never);
  return mdb.repos.nodes.get(n.id)!;
};
const configOf = (p: Project) =>
  resolveConfig({
    global: (mdb.repos.config.get()?.data ?? {}) as ConfigOverrides,
    project: (mdb.repos.projects.get(p.id)?.config_overrides ?? {}) as ConfigOverrides,
  }).config;
const laneScope = (projectId: string, l: string | null) => lanes.scope(projectId, l);
const choose = (p: Project, config: never) =>
  selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb, laneScope }) }, p.id, config, null, now);

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  now = Date.now();
  lanes = new LaneService({ db: mdb, events, config: configOf });
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose as never,
    lanes: {
      load: (pr: Project, ref: string) => lanes.load(pr, ref),
      ofTask: (t: never) => lanes.laneOfTask(t),
    } as never,
  });
  // Lanes that placement refuses while others start: their starts name a node.
  boundTo.clear();
  const start = runs.start.bind(runs);
  runs.start = (p, body, actor, opts) => {
    const need = opts?.lane ? boundTo.get(opts.lane.id) : undefined;
    return start(p, need ? { ...body, node: need } : body, actor, opts);
  };
  mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
});
afterEach(() => mdb.close());

const scheduler = (over: Partial<SchedulerOptions> = {}) =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: choose as never,
    lanes: {
      open: (id) => lanes.openLanes(id),
      hasDevWork: (id, l) => new TaskService({ db: mdb, laneScope }).next(id, 'dev', { lane: l }).task !== null,
    },
    now: () => now,
    ...over,
  });
const project = (workflow: object) =>
  mdb.repos.projects.create({ slug: 'demo', name: 'Demo', config_overrides: { workflow } } as never) as Project;
const task = (p: Project, title: string, over: object = {}) =>
  mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready', ...over } as never);
/**
 * `needs`: the only node that takes its starts (a preferred node refuses nothing, VM-2539); such lanes share a model of
 * their own, so their starts are equal to each other but not to the other streams'.
 */
const openLane = (p: Project, name: string, taskId: string, over: object = {}, needs?: string) => {
  const lane = lanes.open(
    p,
    {
      name,
      tasks: [taskId],
      owned_paths: [`packages/${name.toLowerCase()}/**`],
      justification: 'disjoint files',
      ...(needs ? { model: 'claude-opus-5-6' } : {}),
      ...over,
    },
    { actor: 'owner', kind: 'owner' },
  );
  if (needs) boundTo.set(lane.id, needs);
  return lane;
};
/** What the first passes of the next hour started. */
async function hour(s: Scheduler) {
  const started: string[] = [];
  for (let i = 0; i < 12; i++) {
    for (const r of (await s.tick()).started) started.push(r.run);
    now += 5 * MIN;
  }
  return started.map((id) => mdb.repos.runs.get(id)!);
}

it.each(['direct', 'parallel'] as const)(
  'a lane bound to a node that is away does not stop the other lane and the main stream (%s)',
  async (mode) => {
    node('pi');
    const gpu = node('gpu-box', { status: 'cordoned' });
    const p = project({ mode, max_dev_runs: 4 });
    const train = task(p, 'train the model');
    const web = task(p, 'web page');
    const main = task(p, 'main work');
    const a = openLane(p, 'Model', train.id, {}, gpu.name);
    const b = openLane(p, 'Web', web.id);
    const got = await hour(scheduler());
    expect(
      got.map((r) => r.lane_id).sort(),
      `lane ${a.key} waits for gpu-box; ${main.key} and lane ${b.key} do not`,
    ).toEqual([b.id, null].sort());
  },
);

it('parallel: a due test run no node takes does not stop the dev runs', async () => {
  // pi runs dev work; the node for tests is away.
  node('pi', { settings: { 'runtime.allowed_modes': ['dev', 'merge'] } });
  node('tester', { status: 'cordoned' });
  const p = project({ mode: 'parallel', max_dev_runs: 2 });
  task(p, 'finished work', { status: 'review' });
  task(p, 'next work');
  const got = await hour(scheduler());
  expect(got.map((r) => r.mode)).toEqual(['dev']);
});

it('parallel: a further test session over the node limit for test runs does not stop the dev runs', async () => {
  node('pi', { settings: { 'max_runs_per_mode.test': 1 } });
  const p = project({ mode: 'parallel', max_dev_runs: 2, max_merge_test_runs: 2 });
  const reviews = [1, 2, 3, 4, 5].map((i) => task(p, `finished work ${i}`, { status: 'review' }));
  // One test session runs with a task of its own; four more tasks wait, enough for a second session.
  mdb.repos.runs.create({
    project_id: p.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: mdb.repos.nodes.list()[0]!.id,
    task_ids: [reviews[0]!.id],
  } as never);
  task(p, 'next work');
  const got = await hour(scheduler({ testBacklog: () => 4 }));
  expect(got.map((r) => r.mode)).toEqual(['dev']);
});

it.each([
  ['cordoned', { status: 'cordoned' }],
  ['full', { capacity: { max_runs: 0 } }],
  ['removed', null],
])("a lane's preferred node that is %s leaves the choice to the scheduler (VM-2539)", async (_what, over) => {
  const pi = node('pi');
  const box = node('gpu-box', over ?? {});
  const p = project({ mode: 'parallel', max_dev_runs: 2 });
  const a = openLane(p, 'Model', task(p, 'train the model').id, { node: 'gpu-box' });
  if (!over) mdb.repos.nodes.delete(box.id);
  const pass = await scheduler().tick();
  expect(pass.started.map((x) => mdb.repos.runs.get(x.run)!)).toEqual([
    expect.objectContaining({ lane_id: a.id, node_id: pi.id }),
  ]);
});

it("a lane's preferred node takes its run while it can (VM-2539)", async () => {
  node('a-first');
  const box = node('z-last');
  const p = project({ mode: 'parallel', max_dev_runs: 2 });
  openLane(p, 'Model', task(p, 'train the model').id, { node: 'z-last' });
  const [run] = (await scheduler().tick()).started.map((x) => mdb.repos.runs.get(x.run)!);
  expect(run!.node_id).toBe(box.id);
  // Only a node the start names is pinned: a setup retry may move this one.
  expect(run!.stamps.node_pinned).toBeUndefined();
});

it('control: without a node of its own for the lane every stream starts', async () => {
  node('pi');
  node('gpu-box', { status: 'cordoned' });
  const p = project({ mode: 'direct', max_dev_runs: 4 });
  const train = task(p, 'train the model');
  const web = task(p, 'web page');
  task(p, 'main work');
  const a = openLane(p, 'Model', train.id);
  const b = openLane(p, 'Web', web.id);
  const got = await hour(scheduler());
  expect(got.map((r) => r.lane_id).sort()).toEqual([a.id, b.id, null].sort());
});

it.each(['direct', 'parallel'] as const)(
  'the slot of a refused lane goes to the next stream, one at a time (%s)',
  async (mode) => {
    node('pi');
    const gpu = node('gpu-box', { status: 'cordoned' });
    const p = project({ mode, max_dev_runs: 4 });
    const train = task(p, 'train the model');
    const tune = task(p, 'tune the model');
    const web = task(p, 'web page');
    task(p, 'main work');
    openLane(p, 'Model', train.id, {}, gpu.name);
    openLane(p, 'Tune', tune.id, {}, gpu.name);
    const c = openLane(p, 'Web', web.id);
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { mode, max_dev_runs: 1 } } } as never);
    const pass = await scheduler().tick();
    expect(pass.started.map((x) => mdb.repos.runs.get(x.run)!.lane_id)).toEqual([c.id]);
    expect(pass.refused.map((x) => x.reason)).toEqual([expect.stringMatching(/gpu-box: cordoned/)]);
  },
);

it("equal starts are tried once; the owner's item of a refused lane stays while other runs start", async () => {
  node('pi');
  const gpu = node('gpu-box', { capacity: { max_runs: 0 } });
  const p = project({ mode: 'parallel', max_dev_runs: 4 });
  const train = task(p, 'train the model');
  const tune = task(p, 'tune the model');
  const main = task(p, 'main work');
  openLane(p, 'Model', train.id, {}, gpu.name);
  openLane(p, 'Tune', tune.id, {}, gpu.name);
  const tried: unknown[] = [];
  const spy = Object.create(runs) as RunService;
  spy.start = (...args: Parameters<RunService['start']>) => {
    tried.push(args[3]?.lane?.key ?? null);
    return runs.start(...args);
  };
  const raised: string[] = [];
  let resolved = 0;
  const logged: string[] = [];
  const s = scheduler({
    runs: spy,
    stuck: { raise: (_p, reason) => raised.push(reason), resolve: () => (resolved += 1) },
    log: (m) => logged.push(m),
  });
  const first = await s.tick();
  expect(first.started).toHaveLength(1);
  expect(tried).toEqual(['A', null]);
  mdb.repos.tasks.update(main.id, { status: 'done' } as never);
  runs.end(mdb.repos.runs.get(first.started[0]!.run) as never, 'succeeded', 'done', 'test');
  // Another main run starts in the pass that is past the delay: the lanes still wait for the owner.
  task(p, 'more main work');
  now += 11 * MIN;
  expect((await s.tick()).started).toHaveLength(1);
  expect(raised).toEqual([expect.stringMatching(/gpu-box: at its run limit \(capacity\.max_runs 0\)/)]);
  expect(resolved).toBe(0);
  expect(logged.filter((m) => m === 'scheduler could not start a run')).toHaveLength(1);
});

it('a run that fails at its start ends the turn of the project', async () => {
  node('pi');
  const p = project({ mode: 'direct', max_dev_runs: 4 });
  openLane(p, 'Web', task(p, 'web page').id, { node: 'pi' });
  task(p, 'main work');
  let calls = 0;
  const s = scheduler({
    runs: {
      start: () => (calls++, Promise.resolve({ id: 'r', mode: 'dev', status: 'failed', reason: 'dispatch failed' })),
    } as never,
  });
  expect((await s.tick()).refused.map((x) => x.reason)).toEqual(['dispatch failed']);
  expect(calls).toBe(1);
});
