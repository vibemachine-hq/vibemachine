/**
 * VM-2222: a run kept on a usage limit whose resume its node refuses goes back to sleep and keeps the exclusive device
 * that NodeRunDispatcher.attachDevices (runs/dispatch.ts) locked for that resume. An idle run counts as active, so no
 * other run gets the device while nothing uses it, until a later resume works or the run ends (36 h at most).
 * Expected: a start or resume that failed gives the device back (comment in onExit: "An idle interactive session keeps
 * no device: the next message acquires them again", task 519; startOnNode() does it for the git credentials, VM-688).
 */
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { DeviceService } from '../../../../packages/master/src/nodes/devices.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { ENDED_RUN_STATUSES, RunService } from '../../../../packages/master/src/runs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let project: Project;
let nodeId: string;
let devices: DeviceService;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
let refuse: boolean;

beforeEach(() => {
  db = memoryDb();
  refuse = false;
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
      startRun: () => (refuse ? Promise.reject(new Error('the node did not answer')) : Promise.resolve()),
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

it('a resume the node refuses leaves the device free for other runs', async () => {
  const run = await keptRun();
  refuse = true;
  await expect(runs.resumeLimited(run, 'The usage limit reset; go on.', 'system')).rejects.toThrow('did not answer');
  expect(get(run.id).status).toBe('idle');
  expect(holder()).toBeNull();
});
