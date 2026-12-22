// VM-2222: the scheduler status keeps giving the last refused start as the reason a project waits, long after its cause is
// gone: `reported` (scheduler/service.ts) is cleared only by a start, and status() asks it before "waits for a free
// slot". While the cluster is full the project is not tried again, so the owner reads "no node can take the run: pi:
// cordoned" about a node that is ready, or a usage limit that reset hours ago.
// Expected: SPEC §7 `GET /scheduler`: per project "waiting" with why it waits now (here: a free slot, max_parallel_runs).
import { randomBytes } from 'node:crypto';
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler, type SchedulerOptions } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;
let pi: string;
const MIN = 60_000;

beforeEach(() => {
  now = Date.now();
  mdb = memoryDb(now);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  runs = new RunService({ db: mdb, repos: mdb.repos, accounts, events, connectedNodes: () => mdb.repos.nodes.list() });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'cordoned', capacity: { ...n.capacity, max_runs: 8 } } as never);
  pi = n.id;
  mdb.repos.config.put({ cluster: { max_parallel_runs: 1 } } as never);
});
afterEach(() => mdb.close());

const scheduler = (extra: Partial<SchedulerOptions> = {}) =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    now: () => now,
    ...extra,
  });
const project = (slug: string, priority: number, config_overrides: object = {}) =>
  mdb.repos.projects.create({ slug, name: slug, priority, config_overrides } as never) as Project;
const reasonOf = (s: Scheduler, slug: string) => s.status().projects.find((p) => p.slug === slug)!.reason;

it('after the node came back and another project took the slot the project waits for a free slot', async () => {
  const a = project('a', 5);
  const b = project('b', 1);
  mdb.repos.tasks.create({ project_id: a.id, title: 'work', status: 'ready' } as never);
  const s = scheduler();
  await s.tick();
  expect(reasonOf(s, 'a')).toMatch(/^dev run cannot start: no node can take the run: pi: cordoned/);
  // The owner uncordons the node; the other project, which goes first, gets the only slot.
  mdb.repos.nodes.update(pi, { status: 'ready' } as never);
  mdb.repos.tasks.create({ project_id: b.id, title: 'work', status: 'ready' } as never);
  now += MIN;
  expect((await s.tick()).started.map((r) => r.project)).toEqual(['b']);
  // Three hours later that run still goes on.
  now += 180 * MIN;
  expect((await s.tick()).skipped).toBe('full');
  expect(reasonOf(s, 'a')).toBe('dev run waits for a free slot (max_parallel_runs)');
});

it('the same with equal priorities, for the project and its lane: refused, then the other project got the slot', async () => {
  // Project a runs only on the node pi (cordoned) by its label, b also on the other one.
  const box = mdb.repos.nodes.create({ name: 'box', url: 'http://box', arch: 'arm64' } as never);
  mdb.repos.nodes.update(box.id, { status: 'ready', capacity: { ...box.capacity, max_runs: 8 } } as never);
  mdb.repos.nodes.update(pi, { labels: { site: 'attic' } } as never);
  const a = project('a', 0, {
    workflow: { mode: 'parallel', max_dev_runs: 2 },
    placement: { dev: { require: { site: 'attic' } } },
  });
  const b = project('b', 0);
  for (const p of [a, b]) mdb.repos.tasks.create({ project_id: p.id, title: 'work', status: 'ready' } as never);
  const lane = { id: '01MAEX0000000000000000LANE', key: 'web', name: 'Web', project_id: a.id, paused: null } as never;
  const s = scheduler({ lanes: { open: (id) => (id === a.id ? [lane] : []), hasDevWork: () => true } });
  const first = await s.tick();
  expect({ refused: first.refused.map((r) => r.project), started: first.started.map((r) => r.project) }).toEqual({
    refused: ['a'],
    started: ['b'],
  });
  // The owner uncordons pi; the run of b goes on for three hours.
  mdb.repos.nodes.update(pi, { status: 'ready' } as never);
  now += 180 * MIN;
  expect((await s.tick()).skipped).toBe('full');
  const entry = s.status().projects.find((p) => p.slug === 'a')!;
  const slot = 'waits for a free slot (max_parallel_runs)';
  expect({ project: entry.reason, streams: entry.streams?.map((x) => `${x.stream}: ${x.reason}`) }).toEqual({
    project: `dev run ${slot}`,
    streams: [`web: ${slot}`, `auto: ${slot}`],
  });
});

it('control: a project that was never refused says it waits for a free slot', async () => {
  mdb.repos.nodes.update(pi, { status: 'ready' } as never);
  const a = project('a', 5);
  const b = project('b', 1);
  for (const p of [a, b]) mdb.repos.tasks.create({ project_id: p.id, title: 'work', status: 'ready' } as never);
  const s = scheduler();
  expect((await s.tick()).started.map((r) => r.project)).toEqual(['b']);
  expect(reasonOf(s, 'a')).toBe('dev run waits for a free slot (max_parallel_runs)');
});
