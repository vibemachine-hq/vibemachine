// VM-2441 (found by VM-2222): a taken-over run paused its project's loop only while `idle`; once it answered an owner
// message (`starting`/`running`) new runs started beside it. Nothing starts until the release (SPEC §6.6).
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let project: Project;
let taken: Run;
let scheduler: Scheduler;
let runs: RunService;
let choose: ConstructorParameters<typeof Scheduler>[0]['selectMode'];

beforeEach(() => {
  db = memoryDb();
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db, repos: db.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  db.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  choose = (p, config) =>
    selectMode({ repos: db.repos, tasks: new TaskService({ db }) }, p.id, config, null, Date.now());
  runs = new RunService({
    db,
    repos: db.repos,
    accounts,
    events,
    connectedNodes: () => db.repos.nodes.list(),
    selectMode: choose,
  });
  scheduler = new Scheduler({ repos: db.repos, runs, selectMode: choose });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' } as never);
  db.repos.projects.update(project.id, {
    config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 2 } },
  } as never);
  const task = (title: string, status: string) =>
    db.repos.tasks.create({ project_id: project.id, title, status } as never);
  const mine = task('Cart', 'in_progress');
  task('Search', 'ready');
  taken = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    node_id: n.id,
    takeover: true,
    task_ids: [mine.id],
  } as never) as Run;
});
afterEach(() => db.close());

it('control: while the taken over run waits for the owner nothing starts', async () => {
  expect((await scheduler.tick()).started).toEqual([]);
});

it.each(['starting', 'running'])(
  'while the taken over run answers the owner (%s) nothing starts either',
  async (status) => {
    // What RunService.input() does with the owner's message: the same session goes on, the takeover stays.
    db.repos.runs.update(taken.id, { status, started_at: new Date().toISOString() } as never);
    expect((await scheduler.tick()).started).toEqual([]);
    const entry = scheduler.status().projects.find((p) => p.project_id === project.id);
    expect(entry).toMatchObject({ state: 'running', reason: expect.stringContaining('the owner took over a run') });
  },
);

it('no design variant starts while the taken over run answers', async () => {
  db.repos.runs.update(taken.id, { status: 'running' } as never);
  const designVariants = vi.fn(() => []);
  const s = new Scheduler({ repos: db.repos, runs, selectMode: choose, designVariants });
  await s.tick();
  expect(designVariants).not.toHaveBeenCalled();
  db.repos.runs.update(taken.id, { takeover: false } as never);
  await s.tick();
  expect(designVariants).toHaveBeenCalled();
});

it('after the release the loop goes on', async () => {
  db.repos.runs.update(taken.id, { status: 'stopped', ended_at: new Date().toISOString() } as never);
  expect((await scheduler.tick()).started).toHaveLength(1);
});
