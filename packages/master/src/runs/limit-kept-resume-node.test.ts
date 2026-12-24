// VM-2491 (found by bug hunt VM-2222): a work run kept on a usage limit holds nothing on its node while it waits
// (VM-2035), so other runs take its room. It resumes only where a new run would be placed: SPEC §4.7.1 "sum(requests of
// runs on the node) + new request ≤ allocatable" and the node setting `max_runs_per_mode.<mode>`.
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { RunService, type RunDispatcher } from './index.js';
import { memoryDb } from '../../test/db.js';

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

function devRun(status: 'running' | 'idle', mode: Run['mode'] = 'dev', memoryMb = REQUEST_MB): Run {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: `Work of the ${status} run` } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
    node_id: node.id,
    task_ids: [task.id],
    resources: {
      requests: { cpus: 1, memory_mb: memoryMb, disk_gb: 0, pids: 512 },
      limits: { cpus: 1, memory_mb: memoryMb, disk_gb: null, pids: 512 },
    },
    ...(status === 'idle' ? { reason: 'usage limit (five_hour): the session is kept' } : {}),
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { session_ref: `S-${status}` } as never) as Run;
}

/** Another project: the kept run's own project rules (direct phases) play no part. */
let n = 0;
const other = () => mdb.repos.projects.create({ slug: `beta-${++n}`, name: 'Beta' });

/** The kept run and a new one, both wanted on the node while another dev run works there. */
async function wanted() {
  const kept = devRun('idle');
  const busy = devRun('running');
  const start = await runs.start(project, { mode: 'dev', node: node.id } as never, 'owner').then(
    () => 'started',
    (err: Error) => err.message,
  );
  const resume = await runs.resumeLimited(kept, 'go on', 'system').then(
    () => 'resumed',
    (err: Error) => err.message,
  );
  // It says before it is tried what the resume says, and goes on once the other run ended.
  const held = runs.resumeHold(kept);
  mdb.repos.runs.update(busy.id, { status: 'succeeded' } as never);
  return { start, resume, held, after: runs.resumeHold(kept) };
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
  const { start, resume, held, after } = await wanted();
  expect(start).toMatch(/not enough allocatable resources \(memory/);
  expect(resume).toMatch(/^node pi: not enough allocatable resources \(memory/);
  expect(held).toBe(resume);
  expect(after).toBeNull();
});

it('max_runs_per_mode.dev 1: the node takes one dev run at a time', async () => {
  mdb.repos.nodes.update(node.id, {
    capacity: { ...node.capacity, max_runs: 5 },
    resources: { allocatable: { cpus: 8, memory_mb: 16384 } },
    settings: { 'max_runs_per_mode.dev': 1 },
  } as never);
  const { start, resume, held, after } = await wanted();
  expect(start).toMatch(/at its dev run limit \(max_runs_per_mode\.dev 1\)/);
  expect(resume).toMatch(/^node pi is at its dev run limit \(max_runs_per_mode\.dev 1\)/);
  expect(held).toBe(resume);
  expect(after).toBeNull();
});

it('memory: a chat on the node counts, a run of another mode does not count for the mode limit', () => {
  mdb.repos.nodes.update(node.id, {
    capacity: { ...node.capacity, max_runs: 5 },
    resources: { allocatable: { cpus: 8, memory_mb: 8192 } },
    settings: { 'max_runs_per_mode.dev': 1 },
  } as never);
  const kept = devRun('idle');
  devRun('running', 'test');
  expect(runs.resumeHold({ ...kept, project_id: other().id })).toBeNull();
  devRun('running', 'chat');
  expect(runs.resumeHold({ ...kept, project_id: other().id })).toMatch(/6144 MB requested by 2 active runs/);
});

it('a run that requests more than the whole node resumes once no other work run is there', () => {
  mdb.repos.nodes.update(node.id, {
    capacity: { ...node.capacity, max_runs: 5 },
    resources: { allocatable: { cpus: 8, memory_mb: 4096 } },
  } as never);
  const kept = devRun('idle', 'dev', 6144);
  const small = devRun('running', 'dev', 512);
  expect(runs.resumeHold(kept)).toMatch(/not enough allocatable resources/);
  mdb.repos.runs.update(small.id, { status: 'succeeded' } as never);
  expect(runs.resumeHold(kept)).toBeNull();
});
