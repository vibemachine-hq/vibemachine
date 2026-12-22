// VM-2222: a start that no node takes ends the project's turn in the scheduler's pass (scheduler/service.ts workPass: the
// `break` after noteWait, "placement does not depend on the lane"). It does depend on the start: a lane may name its node,
// and nodes allow or cap modes. So one lane whose node is away, or a due test run no node takes, keeps every other lane
// and the main stream of the project from starting for as long as it lasts, while their nodes and slots are free.
// Expected: SPEC §17.35 "a dev run for every unpaused lane without an active run that has a dev task, then one for the
// main stream"; SPEC §6.2 (VM-1786, parallel) "merge, test and dev runs run at once, each as soon as its work is ready".
import { randomBytes } from 'node:crypto';
import type { ConfigOverrides, Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { LaneService } from '../../../../packages/master/src/lanes/index.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler, type SchedulerOptions } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { resolveConfig } from '../../../../packages/shared/src/index.js';

let mdb: MasterDatabase;
let runs: RunService;
let lanes: LaneService;
let now: number;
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
const openLane = (p: Project, name: string, taskId: string, over: object = {}) =>
  lanes.open(
    p,
    { name, tasks: [taskId], owned_paths: [`packages/${name.toLowerCase()}/**`], justification: 'disjoint files', ...over },
    { actor: 'owner', kind: 'owner' },
  );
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
  'a lane whose node is away does not stop the other lane and the main stream (%s)',
  async (mode) => {
    node('pi');
    const gpu = node('gpu-box', { status: 'cordoned' });
    const p = project({ mode, max_dev_runs: 4 });
    const train = task(p, 'train the model');
    const web = task(p, 'web page');
    const main = task(p, 'main work');
    const a = openLane(p, 'Model', train.id, { node: gpu.name });
    const b = openLane(p, 'Web', web.id);
    const got = await hour(scheduler());
    expect(got.map((r) => r.lane_id).sort(), `lane ${a.key} waits for gpu-box; ${main.key} and lane ${b.key} do not`).toEqual(
      [b.id, null].sort(),
    );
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
