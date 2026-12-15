// VM-1993 (race-): the automatic OOM retry (VM-322) starts its run for the killed run's FIRST task that is not done or
// cancelled — for a dev run that already reviewed (and merged per task) an earlier task, that is the review task, not
// the task it was killed on. The retry then holds the review task: test sessions skip it while the retry runs
// (unmergedReview: "its run … is still queued"), and a retry that fails sends the merged work back to ready.
// Expected (runs/service.ts startOomRetry doc "same mode and open task", SPEC §4.7.1): the retry continues the task
// the run was working on (in progress when it was killed); tasks the run already finished stay test work.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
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

/** A dev run reviewed T1 (merged per task), took T2 and was killed for memory while building it. */
async function killedOnSecondTask() {
  const t1 = mdb.repos.tasks.create({ project_id: project.id, title: 'First task, reviewed' } as never);
  const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Second task, being built' } as never);
  const run = await svc.start(project, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(run.id, { status: 'running', task_ids: [t1.id, t2.id] } as never);
  mdb.repos.tasks.update(t1.id, {
    status: 'review',
    merged: { workspace: { sha: 'a'.repeat(40), at: new Date().toISOString(), run_id: run.id, base: 'main', paths: [] } },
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
