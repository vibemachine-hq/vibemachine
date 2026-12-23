// VM-2222 (core bug hunt, plcx): a dev run kept on a usage limit resumes on a node that has no memory left for it, or
// that is at its limit of runs of that mode. While it waits it holds nothing on the node (VM-2035), so other runs take
// its room; RunService.resumeRoom then asks only for the number of runs (cluster and capacity.max_runs).
// Expected: SPEC §4.7.1 "a run only if sum(requests of runs on node) + new request ≤ allocatable" and
// `max_runs_per_mode.<mode>` "active runs of a mode": it waits, as a new run on that node does (the control).
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const REQUEST_MB = 3072;
let mdb: MasterDatabase;
let runs: RunService;
let project: Project;
let node: Node;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const accounts = new AccountService({ repos: mdb.repos, events } as never);
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
  } as never);
  runs.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: () => Promise.resolve(),
    resume: () => Promise.resolve(),
  } as unknown as RunDispatcher);
});
afterEach(() => mdb.close());

function devRun(status: 'running' | 'idle'): Run {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: `Work of the ${status} run` } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    node_id: node.id,
    task_ids: [task.id],
    resources: {
      requests: { cpus: 1, memory_mb: REQUEST_MB, disk_gb: 0, pids: 512 },
      limits: { cpus: 1, memory_mb: REQUEST_MB, disk_gb: null, pids: 512 },
    },
    ...(status === 'idle' ? { reason: 'usage limit (five_hour): the session is kept' } : {}),
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { session_ref: `S-${status}` } as never) as Run;
}

/** The kept run and a new one, both wanted on the node while another dev run works there. */
async function wanted() {
  const kept = devRun('idle');
  devRun('running');
  const start = await runs.start(project, { mode: 'dev', node: node.id } as never, 'owner').then(
    () => 'started',
    (err: Error) => err.message,
  );
  const resume = await runs.resumeLimited(kept, 'go on', 'system').then(
    () => 'resumed',
    (err: Error) => err.message,
  );
  return { start, resume };
}

it('control: with nothing else on the node the kept run resumes', async () => {
  mdb.repos.nodes.update(node.id, { resources: { allocatable: { cpus: 8, memory_mb: 4096 } } } as never);
  const kept = devRun('idle');
  await runs.resumeLimited(kept, 'go on', 'system');
  expect(mdb.repos.runs.get(kept.id)?.status).toBe('starting');
});

it('memory: the node has room for one of the two runs', async () => {
  mdb.repos.nodes.update(node.id, {
    capacity: { ...node.capacity, max_runs: 5 },
    resources: { allocatable: { cpus: 8, memory_mb: 4096 } },
  } as never);
  const { start, resume } = await wanted();
  expect(start).toMatch(/not enough allocatable resources \(memory/);
  expect(resume).not.toBe('resumed');
});

it('max_runs_per_mode.dev 1: the node takes one dev run at a time', async () => {
  mdb.repos.nodes.update(node.id, {
    capacity: { ...node.capacity, max_runs: 5 },
    resources: { allocatable: { cpus: 8, memory_mb: 16384 } },
    settings: { 'max_runs_per_mode.dev': 1 },
  } as never);
  const { start, resume } = await wanted();
  expect(start).toMatch(/at its dev run limit \(max_runs_per_mode\.dev 1\)/);
  expect(resume).not.toBe('resumed');
});
