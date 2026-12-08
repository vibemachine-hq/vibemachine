// VM-1223 repro: a run stopped while its dispatch is in flight comes back to life. RunService.stop ends a `queued`
// run at once (`stopped`, its tasks released to ready), but NodeRunDispatcher.start, still awaiting the task files
// (or RunService.start awaiting the attachments), then writes `status: 'starting'` over the ended run unconditionally
// and sends run.start to the node: the "stopped" run runs, with its task already handed back to the queue.
import type { NodeRunStartMessage, Project, Run } from '@vibem/shared';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';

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
  // Fails today: status 'starting' (ended_at set) and a run.start went to the node.
  expect({ status: mdb.repos.runs.get(run.id)?.status, sentToNode: sent.length }).toEqual({
    status: 'stopped',
    sentToNode: 0,
  });
});
