// VM-1993: a stop that reaches no node (its agent restarting for an update, or not reconnected yet after a master
// restart) ends the run `stopped (node unreachable)` at once (RunService.stop). The run lives on (VM-1661 re-adoption);
// on reconnect onNodeSessions kills it, the node pushes the run branch and reports run.exit with it — and onExit drops
// that exit because the run already ended: the branch is never merged and the run's tasks were released (redone).
// Expected (SPEC §17.19 soft stops): "the node interrupts it, pushes what was committed and reports the exit, and the
// run merges as usual with the stop's reason".
import type { Project, Run } from '@vibem/shared';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { afterEach, expect, it } from 'vitest';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { PromptService } from '../../../../packages/master/src/prompts/service.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
afterEach(() => mdb.close());

it('a soft stop due while the node agent restarts still merges what the node pushes when it comes back', async () => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  const git = new FakeGitProvider();
  await git.createRepo({ name: 'alpha-workspace' } as never);
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: git.repos.get('alpha-workspace')!.cloneUrl,
  } as never);
  const nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  let connected = false;
  const stops: { reason: string; kill: boolean }[] = [];
  const runs = new RunService({ db: mdb, repos: mdb.repos, events });
  const merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks: new TaskService({ db: mdb, events }),
    prompts: new PromptService({ db: mdb, events }),
    events,
  });
  const dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: () => Promise.resolve(),
      // NodeService.request throws while the node has no channel (its agent restarting).
      stopRun: (_node, _run, reason, kill) => {
        if (!connected) return Promise.reject(new Error('node pi is not connected'));
        stops.push({ reason, kill: kill === true });
        return Promise.resolve(true);
      },
    },
    runs,
    tokens,
    events,
    redactor: new Redactor(),
    git,
    merges,
  });
  runs.setDispatcher(dispatcher);

  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: nodeId,
    task_ids: [task.id],
  } as never) as Run;
  // A guard trip soft-stopped it 2 minutes ago (steer delivered, stamp written); the window is over now.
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

  // The 30 s tick finishes the soft stop while the node agent restarts (node update with re-adoption, VM-1661).
  await runs.finishSoftStops();
  // The node comes back with the re-adopted session; the master kills it; the node pushes the branch and reports.
  connected = true;
  dispatcher.onNodeSessions(nodeId, [run.id]);
  await Promise.resolve();
  const branch = `vibem/run-${run.id}`;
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
  });
  await merges.settled();

  expect(stops.map((s) => s.kill)).toEqual([true]);
  // What the node pushed reaches merge_to (or at least the run records the branch the node pushed).
  expect({
    merged: git.merges.map((m) => m.head),
    branches: (mdb.repos.runs.get(run.id) as Run).branches,
  }).toEqual({ merged: [branch], branches: { workspace: branch } });
});
