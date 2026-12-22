// VM-2222: the automatic OOM retry starts on a task the killed run had blocked, or that waits for the owner, instead of
// the task it was killed on. VM-2022 taught `startOomRetry` (runs/service.ts) to pass over tasks merged on review only: it
// still takes the first claimed task that is not done or cancelled, and a run keeps its claim on a task it blocked.
// The killed task is then not kept for the retry: at dispatch the retry gets whatever ready task ranks first (often still the
// killed one), another run can take it with the old limit, and its model and lane are chosen for the blocked task.
// Expected: VM-2022, comment of startOomRetry: "The task it was killed on … Its in-progress task is back in ready by now".
import { randomBytes } from 'node:crypto';
import type { Project, Run, TaskStatus } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
const connected = new Set<string>();

beforeEach(() => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    resources: { allocatable: { memory_mb: 6144 } },
    last_heartbeat: { at: new Date().toISOString(), cpus: 4, load: [0, 0, 0], ram: { total_mb: 8192, free_mb: 7000 } },
  } as never);
  connected.add(n.id);
  project = mdb.repos.projects.update(project.id, {
    config_overrides: { resources: { limits: { memory_mb: 4096 } } },
  })!;
});
afterEach(() => mdb.close());

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** A dev run left its first task as `first`, took a second one and was killed for memory while it worked on that. */
async function killedOnSecondTask(first: { status: TaskStatus; merged?: boolean }) {
  const t1 = mdb.repos.tasks.create({ project_id: project.id, title: 'First task' } as never);
  const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Second task, being worked on' } as never);
  const run = await svc.start(project, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(run.id, { status: 'running', task_ids: [t1.id, t2.id] } as never);
  mdb.repos.tasks.update(t1.id, {
    status: first.status,
    ...(first.merged
      ? { merged: { workspace: { sha: 'a'.repeat(40), at: new Date().toISOString(), run_id: run.id, base: 'main', paths: [] } } }
      : {}),
  } as never);
  mdb.repos.tasks.update(t2.id, { status: 'in_progress' } as never);
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  await settle();
  const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id) as Run | undefined;
  expect(retry?.resources?.oom_retry_of).toBe(run.id);
  return { t1, t2, retry: retry! };
}

it.each([
  ['a task the run blocked', 'blocked'],
  ['a task that waits for the owner', 'waiting'],
] as const)('the OOM retry continues the task the run was killed on, not %s', async (_name, status) => {
  const { t1, t2, retry } = await killedOnSecondTask({ status });
  expect(mdb.repos.tasks.get(t2.id)?.status).toBe('ready');
  expect(retry.task_ids, `the retry took the ${status} task ${t1.key} instead of ${t2.key}`).toEqual([t2.id]);
});

/** With a more urgent task ready: what the retry gets at dispatch (as `nextTask` in app.ts asks) and what others get. */
async function besideUrgent(first: { status: TaskStatus; merged?: boolean }) {
  const { t2, retry } = await killedOnSecondTask(first);
  mdb.repos.tasks.create({ project_id: project.id, title: 'More urgent work', priority: 0 } as never);
  const next = (runId?: string) => new TaskService({ db: mdb }).next(project.id, 'dev', runId ? { runId } : {}).task?.title;
  const own = next(retry.id);
  for (const t of mdb.repos.tasks.list(project.id)) {
    if (t.priority === 0) mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
  }
  return { killed: t2.title, retryGets: own, othersGet: next() ?? null };
}

it('the retry with the raised limit gets the killed task, and no other run takes it with the old limit', async () => {
  const got = await besideUrgent({ status: 'blocked' });
  expect(got).toEqual({ killed: got.killed, retryGets: got.killed, othersGet: null });
});

it('control: an earlier task merged on review is passed over (VM-2022)', async () => {
  const { t2, retry } = await killedOnSecondTask({ status: 'review', merged: true });
  expect(retry.task_ids).toEqual([t2.id]);
});

it('control: after a task merged on review the killed task is kept for the retry', async () => {
  const got = await besideUrgent({ status: 'review', merged: true });
  expect(got).toEqual({ killed: got.killed, retryGets: got.killed, othersGet: null });
});
