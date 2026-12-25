// A run kept on a usage limit whose resume fails goes back to sleep without the exclusive device and GPU locked for that
// resume (VM-2446); when the node did start it, the run keeps them.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Redactor, type Project, type Run } from '@vibem/shared';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { DeviceService } from '../nodes/devices.js';
import { NodeRunDispatcher } from './dispatch.js';
import { ENDED_RUN_STATUSES, RunService } from './service.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let project: Project;
let nodeId: string;
let devices: DeviceService;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
/** How the node answers a start; null = it starts the run. */
let answer: (() => void) | null;

beforeEach(() => {
  db = memoryDb();
  answer = null;
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  // As app.ts wires it: a lock counts while its run has not ended.
  devices = new DeviceService({
    repos: db.repos,
    runActive: (id: string) => {
      const run = db.repos.runs.get(id);
      return !!run && !ENDED_RUN_STATUSES.has(run.status);
    },
  } as never);
  devices.sync(nodeId, [{ kind: 'usb', match: 'usb-1', name: 'Board', dev_path: '/dev/ttyUSB0' } as never]);
  db.repos.devices.update(db.repos.devices.list(nodeId)[0]!.id, {
    label: 'esp32',
    expose: true,
    exclusive: true,
    all_projects: true,
  } as never);
  runs = new RunService({ db, repos: db.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: db.repos,
    nodes: {
      startRun: async () => {
        await Promise.resolve();
        answer?.();
      },
      stopRun: () => Promise.resolve(true),
    },
    runs,
    tokens: new TokenService({ repos: db.repos }),
    events,
    redactor: new Redactor(),
    devices,
  } as never);
  runs.setDispatcher(dispatcher);
});
afterEach(() => db.close());

const get = (id: string) => db.repos.runs.get(id) as Run;
const holder = () => db.repos.devices.list(nodeId)[0]!.lock_run_id;

/** A device run that hit a usage limit: its node kept the session and the device is free. */
async function keptRun(): Promise<Run> {
  const task = db.repos.tasks.create({
    project_id: project.id,
    title: 'Flash the board',
    requirements: { devices: ['esp32'] },
  } as never);
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    task_ids: [task.id],
  } as never) as Run;
  await dispatcher.start(run);
  expect(holder()).toBe(run.id);
  db.repos.runs.update(run.id, { status: 'running', session_ref: 's-1', started_at: new Date().toISOString() });
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: run.id,
    outcome: 'limited',
    session_kept: true,
    reason: 'usage limit reached',
    exit_code: 0,
    oom: false,
    killed: false,
    at: new Date().toISOString(),
  } as never);
  expect(get(run.id).status).toBe('idle');
  expect(holder()).toBeNull();
  return get(run.id);
}

it('control: a resume that works holds the device again', async () => {
  const run = await keptRun();
  await runs.resumeLimited(run, 'The usage limit reset; go on.', 'system');
  expect(holder()).toBe(run.id);
});

const noAnswer = () => {
  throw new Error('the node did not answer');
};
const resume = (run: Run) => runs.resumeLimited(run, 'The usage limit reset; go on.', 'system');
const reportRunning = (run: Run) =>
  dispatcher.onStatus(nodeId, {
    type: 'run.status',
    run_id: run.id,
    status: 'running',
    image: 'img',
    at: new Date().toISOString(),
  } as never);

it('a resume the node refuses leaves the device free for other runs', async () => {
  const run = await keptRun();
  answer = noAnswer;
  await expect(resume(run)).rejects.toThrow('did not answer');
  expect(get(run.id).status).toBe('idle');
  expect(holder()).toBeNull();
});

it('a resume that gets its device but no GPU gives the device back', async () => {
  const run = await keptRun();
  db.repos.runs.update(run.id, { resources: { limits: {}, requests: {}, gpu: { count: 1 } } } as never);
  await expect(resume(get(run.id))).rejects.toThrow('no GPU');
  expect(get(run.id).status).toBe('idle');
  expect(holder()).toBeNull();
});

it('a node that started the run and answered late: the run gets the device again', async () => {
  const run = await keptRun();
  answer = noAnswer;
  await expect(resume(run)).rejects.toThrow('did not answer');
  reportRunning(run);
  expect(get(run.id).status).toBe('running');
  expect(holder()).toBe(run.id);
});

it('a node that reported the run running before its answer got lost: the run stays active with its device', async () => {
  const run = await keptRun();
  answer = () => {
    reportRunning(run);
    noAnswer();
  };
  await expect(resume(run)).rejects.toThrow('did not answer');
  expect(get(run.id).status).toBe('running');
  expect(holder()).toBe(run.id);
});

it('a node that already runs the session keeps its device', async () => {
  const run = await keptRun();
  answer = () => {
    throw new Error(`run ${run.id} is already active on this node`);
  };
  await expect(resume(run)).rejects.toThrow('already active');
  expect(holder()).toBe(run.id);
});
