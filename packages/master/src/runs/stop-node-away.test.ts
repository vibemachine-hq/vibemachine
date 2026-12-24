// VM-2014 (bug hunt 2026-12-15, finding S3): a stop that reached no node (its agent restarting for an update, or not
// reconnected yet after a master restart) ended the run `stopped (node unreachable)` at once. The run lived on (VM-1661
// re-adoption); on reconnect onNodeSessions killed it, the node pushed the run branch and reported run.exit — and onExit
// dropped that exit because the run had ended: the branch was never merged and the run's tasks were released.
// Now the stop stays pending on the run (`stamps.stop_pending`) and goes out when the node is back; the exit merges as
// usual with the stop's reason (SPEC §17.19 soft stops).
import type { Project, Run } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider } from '../git/index.js';
import { PromptService } from '../prompts/service.js';
import { TaskService } from '../tasks/service.js';
import { NodeRunDispatcher } from './dispatch.js';
import { MergeService } from './merge.js';
import { RunService } from './service.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let runs: RunService;
let merges: MergeService;
let dispatcher: NodeRunDispatcher;
let nodeId: string;
let project: Project;
let connected: boolean;
let stops: { reason: string; kill: boolean }[];
/** What the node answers to a stop: true = stopping, false = it has no such session, null = nothing (a timeout). */
let answer: boolean | null;

beforeEach(async () => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  git = new FakeGitProvider();
  await git.createRepo({ name: 'alpha-workspace' } as never);
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: git.repos.get('alpha-workspace')!.cloneUrl,
  } as never);
  nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  connected = false;
  stops = [];
  answer = true;
  runs = new RunService({ db: mdb, repos: mdb.repos, events });
  merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks: new TaskService({ db: mdb, events }),
    prompts: new PromptService({ db: mdb, events }),
    events,
  });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: () => Promise.resolve(),
      // NodeService.request rejects while the node has no channel (its agent restarting).
      stopRun: (_node, _run, reason, kill) => {
        if (!connected) return Promise.reject(new Error('node pi is not connected'));
        stops.push({ reason, kill: kill === true });
        return answer === null ? Promise.reject(new Error('the node did not answer in time')) : Promise.resolve(answer);
      },
      connected: () => connected,
    },
    runs,
    tokens,
    events,
    redactor: new Redactor(),
    git,
    merges,
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

function runningRun(): Run {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  return mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: nodeId,
    task_ids: [task.id],
  } as never) as Run;
}

/** A guard trip soft-stopped it 3 minutes ago; its 2-minute window is over. */
function softStopped(run: Run): void {
  const at = Date.now() - 3 * 60_000;
  mdb.repos.runs.update(run.id, {
    stamps: {
      soft_stop: {
        kind: 'guard',
        reason: 'api_calls guard exceeded (limit 5)',
        actor: 'system',
        at: new Date(at).toISOString(),
        until: new Date(at + 2 * 60_000).toISOString(),
      },
    },
  } as never);
}

function exit(run: Run, branch: string, how: object = {}): void {
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: run.id,
    outcome: 'stopped',
    reason: 'killed',
    exit_code: 137,
    oom: false,
    killed: true,
    at: new Date().toISOString(),
    branches: { workspace: branch },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'work before the stop' }],
    ...how,
  });
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('a stop while the node is away (VM-2014)', () => {
  it('a soft stop due while the node agent restarts still merges what the node pushes when it comes back', async () => {
    const run = runningRun();
    softStopped(run);

    // The 30 s tick finishes the soft stop while the node agent restarts (node update with re-adoption, VM-1661).
    await runs.finishSoftStops();
    const waiting = mdb.repos.runs.get(run.id) as Run;
    expect(waiting.status).toBe('running');
    expect(waiting.stamps.stop_pending).toMatchObject({ reason: 'api_calls guard exceeded (limit 5)', kill: false });

    // The node comes back with the re-adopted session; the master kills it; the node pushes the branch and reports.
    connected = true;
    dispatcher.onNodeSessions(nodeId, [run.id]);
    await flush();
    const branch = `vibem/run-${run.id}`;
    exit(run, branch);
    await merges.settled();

    expect(stops.map((s) => s.kill)).toEqual([true]);
    const ended = mdb.repos.runs.get(run.id) as Run;
    expect(ended).toMatchObject({ status: 'stopped', reason: 'api_calls guard exceeded (limit 5)' });
    expect(ended.stamps.stop_pending).toBeUndefined();
    expect({ merged: git.merges.map((m) => m.head), branches: ended.branches }).toEqual({
      merged: [branch],
      branches: { workspace: branch },
    });
  });

  it("an owner's stop waits for the node and goes out on the next tick once it is connected", async () => {
    const run = runningRun();
    expect(await runs.stop(run, 'owner')).toMatchObject({ status: 'running', reason: 'stopped by owner' });
    // Still away: the tick sends nothing and keeps it pending.
    await runs.finishSoftStops();
    expect(stops).toEqual([]);
    connected = true;
    await runs.finishSoftStops();
    // Not a soft stop: a graceful stop (the session gets its wrap-up turn).
    expect(stops).toEqual([{ reason: 'stopped by owner', kill: false }]);
    expect((mdb.repos.runs.get(run.id) as Run).stamps.stop_pending).toBeUndefined();
    // A second tick does not send it again.
    await runs.finishSoftStops();
    expect(stops).toHaveLength(1);
    exit(run, `vibem/run-${run.id}`);
    await merges.settled();
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
  });

  it('a node that stays away past the grace loses the run as before', async () => {
    const run = runningRun();
    await runs.stop(run, 'owner');
    dispatcher.onNodeUnreachable({ id: nodeId, name: 'pi' }, 5);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'lost' });
    connected = true;
    await runs.finishSoftStops();
    expect(stops).toEqual([]);
  });
});

// The session ended by itself while the channel was down and its `run.exit` is queued on the node (VM-630). The stop goes
// out at the node's hello and is answered before the node may send that exit.
describe('a waiting stop and the exit queued on the node (VM-2288)', () => {
  const finished = { outcome: 'succeeded', reason: 'agent finished', exit_code: 0, killed: false };
  const now = (run: Run) => mdb.repos.runs.get(run.id) as Run;

  it("the run's own exit decides and its branch is merged, also when the node has no such session any more", async () => {
    const run = runningRun();
    await runs.stop(run, 'owner');
    connected = true;
    answer = false;
    dispatcher.onNodeSessions(nodeId, [run.id]);
    await flush();
    expect(stops).toHaveLength(1);
    expect(now(run).status).toBe('running');
    const branch = `vibem/run-${run.id}`;
    exit(run, branch, finished);
    await merges.settled();
    expect(now(run)).toMatchObject({
      status: 'succeeded',
      reason: 'agent finished',
      branches: { workspace: branch },
    });
    expect(git.merges.map((m) => m.head)).toEqual([branch]);
    await runs.finishSoftStops();
    expect(stops).toHaveLength(1);
  });

  it('no exit came: the next tick ends the run, since the node has no such session', async () => {
    const run = runningRun();
    await runs.stop(run, 'owner');
    connected = true;
    answer = false;
    dispatcher.onNodeSessions(nodeId, [run.id]);
    await flush();
    await runs.finishSoftStops();
    expect(now(run)).toMatchObject({ status: 'stopped', reason: 'stopped by owner (not running on its node)' });
  });

  it('a stop the connected node does not answer waits and is sent again; the exit still merges', async () => {
    const run = runningRun();
    connected = true;
    answer = null;
    expect(await runs.stop(run, 'owner')).toMatchObject({ status: 'running', reason: 'stopped by owner' });
    await runs.finishSoftStops();
    expect(stops).toHaveLength(2);
    expect(now(run)).toMatchObject({ status: 'running', stamps: { stop_pending: { reason: 'stopped by owner' } } });
    answer = true;
    await runs.finishSoftStops();
    expect(now(run).stamps.stop_pending).toBeUndefined();
    const branch = `vibem/run-${run.id}`;
    exit(run, branch);
    await merges.settled();
    expect(now(run)).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
    expect(git.merges.map((m) => m.head)).toEqual([branch]);
  });
});
