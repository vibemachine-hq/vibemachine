// VM-2497 (found by bug hunt VM-2222): `Task.run_wait` says why the task's run profile keeps it from starting (VM-1911),
// null = nothing holds it. It went away only when a run was started for that very task; one that took it with `vibem next`
// / `vibem task start` left "Run waits: account … limited" on a task in progress and done.
import { randomBytes } from 'node:crypto';
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { RunService } from '../runs/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService, type TaskActor } from './service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let project: Project;
let runs: RunService;
let tasks: TaskService;
let accountId: string;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accountId = accounts.create(
    { provider: 'claude', name: 'big', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  ).id;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(node.id, { status: 'ready' });
  tasks = new TaskService({ db: mdb, events });
  runs = new RunService({ db: mdb, repos: mdb.repos, accounts, events, connectedNodes: () => mdb.repos.nodes.list() });
});
afterEach(() => mdb.close());

const pinned = (title: string) =>
  mdb.repos.tasks.create({
    project_id: project.id,
    title,
    status: 'ready',
    run_profile: { account: 'big' },
  } as never) as Task;
const wait = (t: Task) => mdb.repos.tasks.get(t.id)!.run_wait?.reason ?? null;
const limited = (on: boolean) =>
  mdb.repos.accounts.update(accountId, {
    state: on ? 'limited' : 'ok',
    limited_until: on ? new Date(Date.now() + 3_600_000).toISOString() : null,
  } as never);

/** The scheduler's start for the task is refused while the pinned account is limited; then the limit resets. */
async function refusedOnce(task: Task) {
  limited(true);
  await expect(runs.start(project, { task: task.key }, 'scheduler')).rejects.toMatchObject({ statusCode: 409 });
  expect(wait(task)).toMatch(/waits: account big/);
  limited(false);
}

it('control: a run started for the task clears the reason', async () => {
  const task = pinned('Export invoices as PDF');
  await refusedOnce(task);
  await runs.start(project, { task: task.key }, 'scheduler');
  expect(wait(task)).toBeNull();
});

it('a run of the same profile that takes the task itself clears the reason too', async () => {
  const task = pinned('Export invoices as PDF');
  await refusedOnce(task);
  // After the reset another task of the profile is first in line; its run goes on with this one.
  const run = (await runs.start(project, { task: pinned('Urgent fix').key }, 'scheduler')) as Run;
  mdb.repos.runs.update(run.id, { status: 'running', started_at: run.created_at } as never);
  const next = tasks.next(project.id, 'dev', { run: mdb.repos.runs.get(run.id) } as never).task;
  expect(next).not.toBeNull();
  const who = { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' } as TaskActor;
  const taken = tasks.act(mdb.repos.tasks.get(task.id)!, 'start', who);
  expect({ status: taken.status, run_wait: wait(task) }).toEqual({ status: 'in_progress', run_wait: null });
});

it.each(['cancelled', 'backlog', 'blocked', 'done'] as const)(
  'a task set to %s waits for no account any more',
  async (to) => {
    const task = pinned('Export invoices as PDF');
    await refusedOnce(task);
    const owner = { kind: 'owner', actor: 'owner' } as TaskActor;
    tasks.update(mdb.repos.tasks.get(task.id)!, { status: to, reason: 'planned anew' }, owner);
    expect(mdb.repos.tasks.get(task.id)!.status).toBe(to);
    expect(wait(task)).toBeNull();
  },
);

it('an edit that leaves the task ready keeps the reason', async () => {
  const task = pinned('Export invoices as PDF');
  await refusedOnce(task);
  tasks.update(mdb.repos.tasks.get(task.id)!, { priority: 1 }, { kind: 'owner', actor: 'owner' } as TaskActor);
  expect(wait(task)).toMatch(/waits: account big/);
});
