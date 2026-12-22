// VM-2222: the episode "work waits for a node" (VM-948) of a project ends in every scheduler pass in which other projects
// take the last cluster slot: the pass stops before it tries the project, and `settleWaits` (scheduler/service.ts) reads
// "not tried" as "no longer waits for a node". An open item resolves with that text and the 15 minutes start again, so
// on a busy cluster the owner is never told that the work can run nowhere.
// Expected: SPEC §7 (VM-948): the item resolves "when a run of its mode/lane starts or its work stops waiting for a node
// (gone, or a run of it is active)"; ready work no node takes for `cluster.placement_wait_minutes` raises it.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { HealthItems } from '../../../../packages/master/src/inbox/health.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import {
  placementWaitItem,
  placementWaitKey,
  PLACEMENT_WAIT_PREFIX,
} from '../../../../packages/master/src/scheduler/placement-wait.js';
import { Scheduler, type SchedulerOptions } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;
let pi: string;
const MIN = 60_000;
const health = () => new HealthItems({ repos: mdb.repos, now: () => now });
const items = () =>
  mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key?.startsWith(PLACEMENT_WAIT_PREFIX));

/** The `placementWait` hooks as app.ts wires them (as in scheduler/placement-wait.test.ts). */
const placementWait: NonNullable<SchedulerOptions['placementWait']> = {
  raise: (p, stream, reason, since, forceNode) =>
    void health().raise({
      ...placementWaitItem({
        project: p,
        stream,
        reason,
        since,
        forceNode,
        nodeIds: new Map(mdb.repos.nodes.list().map((n) => [n.name, n.id])),
      }),
      project_id: p.id,
      urgency: 'urgent',
    }),
  resolve: (p, stream, why) => void health().resolve(placementWaitKey(p.id, stream), why),
  sweep: () => undefined,
};

beforeEach(() => {
  now = Date.now();
  mdb = memoryDb(now);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const choose = (p: Project, config: never) =>
    selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now);
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose as never,
  });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    capacity: { ...n.capacity, max_runs: 8 },
    resources: { allocatable: { memory_mb: 32_768 } },
  } as never);
  pi = n.id;
  mdb.repos.config.put({ cluster: { max_parallel_runs: 1 } } as never);
});
afterEach(() => mdb.close());

const scheduler = () =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    placementWait,
    now: () => now,
  });
const work = (p: Project, title: string) =>
  mdb.repos.tasks.create({ project_id: p.id, title, status: 'ready' } as never);

/** A controller session holds most of the node's memory (it takes no cluster slot): the `heavy` project's runs do not
 * fit beside it, small ones of the higher-priority project `other` (no work yet) do. */
function world() {
  const holder = mdb.repos.projects.create({ slug: 'holder', name: 'Holder' } as never) as Project;
  mdb.repos.runs.create({
    project_id: holder.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: pi,
    resources: { requests: { cpus: 1, memory_mb: 20_480, disk_gb: 1, pids: 64 }, limits: {} },
  } as never);
  const heavy = mdb.repos.projects.create({
    slug: 'heavy',
    name: 'Heavy',
    priority: 5,
    config_overrides: { resources: { requests: { memory_mb: 16_384 }, limits: { memory_mb: 16_384 } } },
  } as never) as Project;
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other', priority: 1 } as never) as Project;
  work(heavy, 'train the model');
  return { heavy, other };
}
const endRuns = (p: Project) => {
  for (const r of mdb.repos.runs.list({ project_id: p.id }) as Run[]) {
    if (r.status !== 'queued') continue;
    runs.end(r, 'succeeded', 'done', 'test');
    for (const t of mdb.repos.tasks.list(p.id)) mdb.repos.tasks.update(t.id, { status: 'done' });
  }
};

it('an open item stays while its work still waits, also when another project takes the last slot', async () => {
  const { heavy, other } = world();
  const s = scheduler();
  await s.tick();
  now += 16 * MIN;
  const pass = await s.tick();
  expect(items().map((i) => i.status), JSON.stringify(pass)).toEqual(['open']);
  // The other project gets a task: its run takes the only slot.
  work(other, 'small fix');
  now += MIN;
  expect((await s.tick()).started.map((r) => r.project)).toEqual(['other']);
  expect(new TaskService({ db: mdb }).next(heavy.id, 'dev').task?.title).toBe('train the model');
  const item = items()[0]!;
  expect({ status: item.status, context: /Recovered.*/.exec(item.context)?.[0] ?? null }).toEqual({
    status: 'open',
    context: null,
  });
});

it('the item is raised after 15 min of waiting although other projects took a slot in between', async () => {
  const { other } = world();
  const s = scheduler();
  // Eighty minutes: every ten minutes the other project has a short run, in between the slot is free.
  for (let i = 0; i < 8; i++) {
    await s.tick();
    now += 5 * MIN;
    work(other, `fix ${i}`);
    expect((await s.tick()).started.map((r) => r.project)).toEqual(['other']);
    now += 5 * MIN;
    endRuns(other);
  }
  expect(items().map((i) => i.title)).toEqual(['Dev runs wait for a node in heavy']);
});

it('control: passes that find every slot taken leave the episode alone', async () => {
  const { other } = world();
  const s = scheduler();
  await s.tick();
  now += 16 * MIN;
  await s.tick();
  mdb.repos.runs.create({ project_id: other.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low', status: 'running' } as never);
  now += MIN;
  expect((await s.tick()).skipped).toBe('full');
  expect(items().map((i) => i.status)).toEqual(['open']);
});
