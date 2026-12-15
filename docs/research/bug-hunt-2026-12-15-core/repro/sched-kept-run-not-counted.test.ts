// VM-1993: the scheduler does not count a work run kept on a usage limit (VM-1677, status idle; LimitedSessions resumes
// it later without any slot check): its project looks free, so another dev run starts beside it — a second main-stream
// dev run in workflow.mode direct, a second dev run with workflow.max_dev_runs 1.
// Expected: SPEC §17.35 "Work cycle": direct = "one dev run, or one per open lane (capped by max_dev_runs)";
// max_dev_runs = dev runs of the project at once; SPEC §6.4 kept sessions: "its tasks stay with it".
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { isLimitKept } from '../../../../packages/master/src/runs/limit-resume.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';

let mdb: MasterDatabase;
let runs: RunService;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  now = Date.now();
  const choose = (p: Project, config: never) =>
    selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now);
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: choose,
  });
});
afterEach(() => mdb.close());

/** A project with two ready dev tasks, the first held in progress by a dev run kept on a usage limit (VM-1677). */
function projectWithKeptRun(overrides: object): { p: Project; kept: Run } {
  const p = mdb.repos.projects.create({ slug: 'a', name: 'a', config_overrides: overrides } as never);
  const t1 = mdb.repos.tasks.create({ project_id: p.id, title: 'first', status: 'ready' } as never);
  mdb.repos.tasks.create({ project_id: p.id, title: 'second', status: 'ready' } as never);
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: [t1.id],
  } as never);
  mdb.repos.runs.update(run.id, { started_at: new Date(now - 3_600_000).toISOString() } as never);
  mdb.repos.tasks.update(t1.id, { status: 'in_progress' } as never);
  // The node kept the session on the limit; the master keeps the run idle with its task (dispatch.onExit).
  mdb.repos.runs.update(run.id, {
    status: 'idle',
    session_ref: 'S1',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
  } as never);
  const kept = mdb.repos.runs.get(run.id)! as Run;
  expect(isLimitKept(kept)).toBe(true);
  return { p, kept };
}

const scheduler = () =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (p, config) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, now),
    now: () => now,
  });

it('workflow.mode direct, one stream: no second main-stream dev run beside a kept one', async () => {
  projectWithKeptRun({ workflow: { mode: 'direct' } });
  const pass = await scheduler().tick();
  expect(pass.started, 'a second dev run started beside the kept session').toEqual([]);
});

it('workflow.max_dev_runs 1 (parallel mode): the kept dev run fills the one dev slot', async () => {
  projectWithKeptRun({ workflow: { mode: 'parallel', max_dev_runs: 1 } });
  const pass = await scheduler().tick();
  expect(pass.started, 'a second dev run started beside the kept session').toEqual([]);
});
