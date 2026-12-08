// VM-1276 (found by the VM-1223 bug hunt): a run stopped while its dispatch is in flight comes back to life. RunService.stop ends a `queued`
// run at once (`stopped`, its tasks released to ready), but NodeRunDispatcher.start, still awaiting the task files
// (or RunService.start awaiting the attachments), then writes `status: 'starting'` over the ended run unconditionally
// and sends run.start to the node: the "stopped" run runs, with its task already handed back to the queue.
import { Redactor, type NodeRunStartMessage, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from './db.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { NodeRunDispatcher } from '../src/runs/dispatch.js';
import { RunService } from '../src/runs/service.js';

let mdb: MasterDatabase;
let project: Project;
let nodeId: string;
let sent: NodeRunStartMessage['run'][];
let release: () => void;
let dispatcher: NodeRunDispatcher;
let runs: RunService;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  sent = [];
  runs = new RunService({ db: mdb, repos: mdb.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: (_node, run) => {
        sent.push(run);
        return Promise.resolve();
      },
      stopRun: () => Promise.resolve(true),
    },
    runs,
    tokens,
    events,
    redactor: new Redactor(),
    // Loading the task's files takes a moment (a git provider call in production).
    taskFiles: () =>
      new Promise((resolve) => {
        release = () => resolve({ files: [], skipped: 0 });
      }),
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

it('a run stopped while queued stays stopped and never reaches its node', async () => {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    task_ids: [task.id],
  } as never) as Run;
  expect(run.status).toBe('queued');
  const dispatching = dispatcher.start(run);
  // The owner (or a budget stop, an archive) stops the queued run meanwhile: it ends at once, the task goes back.
  const stopped = await runs.stop(mdb.repos.runs.get(run.id)!, 'owner');
  expect(stopped.status).toBe('stopped');
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
  release();
  await dispatching.catch(() => undefined);
  // Before VM-1276: status 'starting' (ended_at set) and a run.start went to the node.
  expect({ status: mdb.repos.runs.get(run.id)?.status, sentToNode: sent.length }).toEqual({
    status: 'stopped',
    sentToNode: 0,
  });
});
