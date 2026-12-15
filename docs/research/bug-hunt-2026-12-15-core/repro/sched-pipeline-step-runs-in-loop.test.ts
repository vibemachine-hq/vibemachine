// VM-1993: runs of pipeline agent steps (VM-1190, `run.pipeline_step`: no task, verdict only) count as the project's task
// loop: three pass verdicts in a row stall the project; in direct mode a pipeline test step counts as the test phase
// (the review tasks lose it); in parallel mode an active step run blocks every auto-stream dev run (it has no task).
// Expected: SPEC §17.45.10: the step's run does only its instruction — "no task, no review queue, no test role";
// SPEC §6.2 direct mode: the test phase after a dev phase verifies the review tasks.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { selectMode } from '../../../../packages/master/src/runs/mode.js';
import { StallMonitor } from '../../../../packages/master/src/runs/stall.js';
import { TaskService } from '../../../../packages/master/src/tasks/index.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let project: Project;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  now = Date.now();
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' } as never) as Project;
});
afterEach(() => mdb.close());

const step = (name: string) => ({
  pipeline_run_id: '01M9VKHW5HP4WSXXCM5K9PGC2W',
  pipeline: 'deploy',
  step: name,
  instruction: 'check the staging site',
  inputs: {},
});

/** A finished run; `pipeline` makes it a pipeline agent step's run that gave a pass verdict. */
function endedRun(mode: Run['mode'], startedAgoMs: number, endedAgoMs: number, pipeline = false): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    ...(pipeline ? { pipeline_step: step(`qa-${startedAgoMs}`) } : {}),
  } as never);
  mdb.repos.runs.update(run.id, {
    status: 'succeeded',
    started_at: new Date(now - startedAgoMs).toISOString(),
    ended_at: new Date(now - endedAgoMs).toISOString(),
    ...(pipeline ? { verdict: { result: 'pass', message: 'site is up', at: new Date(now).toISOString() } } : {}),
  } as never);
  return mdb.repos.runs.get(run.id)! as Run;
}

describe('pipeline agent step runs and the stall monitor (VM-1993)', () => {
  it('three pipeline check runs with a pass verdict do not stall the project', () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const stall = new StallMonitor({ repos: mdb.repos, events, now: () => now });
    let last: Run | undefined;
    for (let i = 3; i >= 1; i--) {
      last = endedRun('test', i * HOUR, i * HOUR - 600_000, true);
      stall.recordProgress(last);
    }
    expect(stall.check(last!), 'the project stalled on three pipeline checks').toEqual({ stalled: false });
  });
});

describe('pipeline agent step runs and the direct-mode phases (VM-1993)', () => {
  it('a pipeline test step after a closed dev phase is not the test phase: the review tasks still get one', () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 4 } },
    } as never);
    const config = { workflow: { mode: 'direct' }, cycle: { max_hours: 4 } } as never;
    const tasks = new TaskService({ db: mdb });
    mdb.repos.tasks.create({ project_id: project.id, title: 'handed in', status: 'review' } as never);
    mdb.repos.tasks.create({ project_id: project.id, title: 'next feature', status: 'ready' } as never);
    // The dev phase ran 5 h (max 4 h) and ended: the test phase is due.
    endedRun('dev', 5 * HOUR, 10 * 60_000);
    expect(selectMode({ repos: mdb.repos, tasks }, project.id, config, null, now)).toMatchObject({ mode: 'test' });
    // A deploy pipeline's QA step ran a test-mode run (no task, verdict only) and ended.
    endedRun('test', 8 * 60_000, 60_000, true);
    const after = selectMode({ repos: mdb.repos, tasks }, project.id, config, null, now);
    expect(after.mode, `the review task lost its test phase: ${after.reason}`).toBe('test');
  });
});

describe('pipeline agent step runs and the auto stream (VM-1993)', () => {
  it('parallel mode: a research step run (no task, ever) does not hold back the dev runs of ready tasks', async () => {
    const { randomBytes } = await import('node:crypto');
    const { AccountService } = await import('../../../../packages/master/src/accounts/index.js');
    const { SecretVault } = await import('../../../../packages/master/src/secrets/vault.js');
    const { RunService } = await import('../../../../packages/master/src/runs/service.js');
    const { Scheduler } = await import('../../../../packages/master/src/scheduler/service.js');
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
    const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
    accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
    const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 8 } } as never);
    mdb.repos.config.put({ cluster: { max_parallel_runs: 8 } } as never);
    mdb.repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
    const tasks = () => new TaskService({ db: mdb });
    const choose = (p: Project, config: never) =>
      selectMode({ repos: mdb.repos, tasks: tasks() }, p.id, config, null, now);
    const runs = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      connectedNodes: () => mdb.repos.nodes.list(),
      selectMode: choose,
    });
    mdb.repos.tasks.create({ project_id: project.id, title: 'feature', status: 'ready' } as never);
    // A pipeline research step's dev run is working (it takes no task: tasks/next refuses it one).
    const step = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      pipeline_step: { ...stepOf('research'), kind: 'research' },
    } as never);
    mdb.repos.runs.update(step.id, { started_at: new Date(now - 60_000).toISOString() } as never);
    const s = new Scheduler({
      repos: mdb.repos,
      runs,
      selectMode: choose,
      now: () => now,
      lanes: { open: () => [], hasDevWork: (id, lane) => tasks().next(id, 'dev', { lane }).task !== null },
    });
    const pass = await s.tick();
    expect(pass.started.map((x) => x.mode), 'no dev run starts while a pipeline step run is active').toEqual(['dev']);
  });
});

function stepOf(name: string) {
  return step(name);
}
