// VM-2022 (found by bug hunt VM-1993): the automatic OOM retry (VM-322) starts its run for the killed run's FIRST task that is not done or
// cancelled — for a dev run that already reviewed (and merged per task) an earlier task, that is the review task, not
// the task it was killed on. The retry then holds the review task: test sessions skip it while the retry runs
// (unmergedReview: "its run … is still queued"), and a retry that fails sends the merged work back to ready.
// Expected (runs/service.ts startOomRetry doc "same mode and open task", SPEC §4.7.1): the retry continues the task
// the run was working on (in progress when it was killed); tasks the run already finished stay test work.
import { randomBytes } from 'node:crypto';
import type { Project, Run, TaskStatus } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { RunService } from './service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
const connected = new Set<string>();

beforeEach(() => {
  // The repository clock near the real one: `unmergedReview` looks at runs of the last two days by Date.now().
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

/**
 * A dev run left T1 (default: reviewed, merged per task; or in another status), took T2 and was killed for memory
 * while building it.
 */
async function killedOnSecondTask(first: TaskStatus = 'review') {
  const t1 = mdb.repos.tasks.create({ project_id: project.id, title: 'First task' } as never);
  const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Second task, being built' } as never);
  const run = await svc.start(project, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(run.id, { status: 'running', task_ids: [t1.id, t2.id] } as never);
  mdb.repos.tasks.update(t1.id, {
    status: first,
    ...(first === 'review'
      ? {
          merged: {
            workspace: { sha: 'a'.repeat(40), at: new Date().toISOString(), run_id: run.id, base: 'main', paths: [] },
          },
        }
      : {}),
  } as never);
  mdb.repos.tasks.update(t2.id, { status: 'in_progress' } as never);
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  await settle();
  const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id) as Run | undefined;
  expect(retry?.resources?.oom_retry_of).toBe(run.id);
  return { t1, t2, retry: retry! };
}

it('the OOM retry continues the task the run was killed on, not the one it already reviewed', async () => {
  const { t2, retry } = await killedOnSecondTask();
  expect(retry.task_ids).toEqual([t2.id]);
});

// VM-2308: a run keeps its claim on a task it blocked or left waiting, so that one stays the first of its tasks. A
// `ready` one is a task it gave back.
it.each(['blocked', 'waiting', 'ready'] as const)('the OOM retry passes over a first task left %s', async (status) => {
  const { t2, retry } = await killedOnSecondTask(status);
  expect(mdb.repos.tasks.get(t2.id)?.status).toBe('ready');
  expect(retry.task_ids).toEqual([t2.id]);
});

it('the retry gets the killed task before more urgent work, and no other run takes it with the old limit', async () => {
  const { t2, retry } = await killedOnSecondTask('blocked');
  const urgent = mdb.repos.tasks.create({ project_id: project.id, title: 'More urgent work', priority: 0 } as never);
  const next = (runId?: string) => new TaskService({ db: mdb }).next(project.id, 'dev', runId ? { runId } : {}).task;
  expect(next(retry.id)?.id).toBe(t2.id);
  mdb.repos.tasks.update(urgent.id, { status: 'in_progress' } as never);
  expect(next()).toBeNull();
});

it('a test run killed for memory is retried for the task it was verifying, not one it sent back', async () => {
  const tasks = ['Rejected', 'Being verified'].map((title) =>
    mdb.repos.tasks.create({ project_id: project.id, title } as never),
  );
  const run = await svc.start(project, { mode: 'test' }, 'owner');
  mdb.repos.runs.update(run.id, { status: 'running', task_ids: tasks.map((t) => t.id) } as never);
  mdb.repos.tasks.update(tasks[1]!.id, { status: 'review' } as never);
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  await settle();
  const retry = mdb.repos.runs.list({ project_id: project.id }).find((r) => r.id !== run.id);
  expect(retry).toMatchObject({ mode: 'test', task_ids: [tasks[1]!.id] });
});

it('while the retry runs, a test session can verify the task the killed run merged on review', async () => {
  const { t1 } = await killedOnSecondTask();
  const answer = new TaskService({ db: mdb }).next(project.id, 'test', { explain: true });
  expect({ task: answer.task?.id ?? null, reason: answer.reason ?? null }).toEqual({ task: t1.id, reason: null });
});

it('a retry that fails does not send the merged review task back to ready', async () => {
  const { t1, retry } = await killedOnSecondTask();
  mdb.repos.runs.update(retry.id, { status: 'running' } as never);
  svc.end(mdb.repos.runs.get(retry.id)!, 'failed', 'exit code 1', 'node');
  await settle();
  expect(mdb.repos.tasks.get(t1.id)).toMatchObject({ status: 'review' });
});
