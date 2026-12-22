/**
 * VM-2222: a run the owner took over pauses its project's loop only while it waits for the owner. As soon as it answers
 * a message its status is `running`, and the scheduler (tick() and sidePass(), scheduler/service.ts) looks for taken
 * over runs among the `idle` ones only: with lanes or `workflow.mode: parallel` new runs start in the owner's turns.
 * Expected: nothing starts until the release (SPEC §6.6 "the scheduler starts nothing in the project meanwhile"; the
 * comment at the check says "pauses its project's loop until release, idle or not"). Control: the idle run pauses it.
 */
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let project: Project;
let taken: Run;
let scheduler: Scheduler;

beforeEach(() => {
  db = memoryDb();
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db, repos: db.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  db.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  const choose = (p: Project, config: Parameters<typeof selectMode>[2]) =>
    selectMode({ repos: db.repos, tasks: new TaskService({ db }) }, p.id, config, null, Date.now());
  const runs = new RunService({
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

it('while the taken over run answers the owner nothing starts either', async () => {
  // What RunService.input() does with the owner's message: the same session goes on, the takeover stays.
  db.repos.runs.update(taken.id, { status: 'running', started_at: new Date().toISOString() } as never);
  expect((await scheduler.tick()).started).toEqual([]);
});
