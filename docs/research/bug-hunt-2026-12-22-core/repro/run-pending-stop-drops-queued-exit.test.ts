// VM-2222 (core bug hunt 2026-12-22): a run ends on its node while the channel is down (its `run.exit` waits in the
// node's outbox, its branch is pushed) and a stop is pending on it (VM-2014). When the node answers the pending
// `run.stop` with "not active" before its queued exit arrives, the master ends the run "(not running on its node)" and
// drops the exit: the pushed branch is never merged. Expected (SPEC §17.19, VM-2014; VM-630): the exit decides, its
// branch is merged. The last test is a reach check over a real channel; it passes on loopback (the exit came in first).
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { PromptService } from '../../../../packages/master/src/prompts/service.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

const exitOf = (run: Run) => ({
  type: 'run.exit' as const,
  run_id: run.id,
  outcome: 'succeeded' as const,
  reason: 'agent finished',
  exit_code: 0,
  oom: false,
  killed: false,
  at: new Date().toISOString(),
  branches: { workspace: `vibem/run-${run.id}` },
  commits: [{ repo: 'workspace', sha: 'c1', message: 'work before the stop' }],
});

const until = async (what: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

describe('dispatcher: a pending stop and a queued exit', () => {
  let mdb: MasterDatabase;
  let git: FakeGitProvider;
  let runs: RunService;
  let merges: MergeService;
  let dispatcher: NodeRunDispatcher;
  let nodeId: string;
  let project: Project;
  let connected: boolean;

  beforeEach(async () => {
    mdb = memoryDb();
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
        // The session ended while the channel was down: the node answers `run <id> is not active on this node`.
        stopRun: () =>
          connected ? Promise.resolve(false) : Promise.reject(new Error('node pi is not connected')),
        connected: () => connected,
      },
      runs,
      tokens: new TokenService({ repos: mdb.repos }),
      events,
      redactor: new Redactor(),
      git,
      merges,
    });
    runs.setDispatcher(dispatcher);
  });
  afterEach(() => mdb.close());

  const running = () =>
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: nodeId,
    } as never) as Run;

  it('control: without a pending stop the queued exit ends the run and merges its branch', async () => {
    const run = running();
    connected = true;
    dispatcher.onNodeSessions(nodeId, [run.id]);
    await new Promise((r) => setTimeout(r, 0));
    dispatcher.onExit(nodeId, exitOf(run));
    await merges.settled();
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'succeeded' });
    expect(git.merges.map((m) => m.head)).toEqual([`vibem/run-${run.id}`]);
  });

  it('with a pending stop the queued exit still merges what the node pushed', async () => {
    const run = running();
    expect((await runs.stop(run, 'owner')).stamps.stop_pending).toBeDefined();
    // The node is back: `active_runs` lists the run because its exit is queued (VM-630); the exit follows `welcome`.
    connected = true;
    dispatcher.onNodeSessions(nodeId, [run.id]);
    await new Promise((r) => setTimeout(r, 0));
    dispatcher.onExit(nodeId, exitOf(run));
    await merges.settled();
    const ended = mdb.repos.runs.get(run.id) as Run;
    expect({ merged: git.merges.map((m) => m.head), branches: ended.branches, reason: ended.reason }).toMatchObject({
      merged: [`vibem/run-${run.id}`],
      branches: { workspace: `vibem/run-${run.id}` },
    });
  });
});

describe('reach check: real master and node agent on loopback (passes: the queued exit is handled first)', () => {
  let app: FastifyInstance;
  let db: MasterDatabase;
  let agent: NodeAgent | undefined;
  afterEach(async () => {
    agent?.stop();
    await app?.close();
    db?.close();
  });

  it('merges the branch of a run that ended while its node was away and a stop was pending', async () => {
    db = memoryDb();
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens: new TokenService({ repos: db.repos }),
      git,
    });
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const url = `http://127.0.0.1:${port}`;
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: git.repos.get('alpha-workspace')!.cloneUrl,
    } as never);
    const join = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: join.secret, name: 'pi', hello: nodeHello() });
    const active = new Set<string>();
    const asked: string[] = [];
    agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: [...active] }),
      heartbeat: () => ({ cpu: 1 }),
      runs: {
        start: () => Promise.resolve(),
        stop: (id: string) => {
          asked.push(id);
          return Promise.resolve(active.has(id));
        },
      },
      // The channel is down for half a second.
      initialBackoffMs: 500,
      maxBackoffMs: 500,
    });
    agent.start();
    await until(() => agent!.state === 'connected');
    const node = db.repos.nodes.list()[0]!;
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    } as never) as Run;
    active.add(run.id);

    // The channel drops; the session ends before it is back (its exit waits in the node's outbox).
    (agent as unknown as { ws: { close(): void } }).ws.close();
    await until(() => agent!.state !== 'connected');
    active.delete(run.id);
    agent.reportRun(exitOf(run));
    const stopped = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/stop`,
      headers: { authorization: `Bearer ${new TokenService({ repos: db.repos }).create({ scope: 'owner' }).secret}` },
      payload: {},
    });
    const pendingWhileAway = (db.repos.runs.get(run.id) as Run).stamps.stop_pending !== undefined;
    await until(() => agent!.state === 'connected');
    await until(() => !['running'].includes((db.repos.runs.get(run.id) as Run).status));
    await new Promise((r) => setTimeout(r, 300));
    const ended = db.repos.runs.get(run.id) as Run;
    expect({
      stop: stopped.statusCode,
      pendingWhileAway,
      asked,
      status: ended.status,
      reason: ended.reason,
      branches: ended.branches,
      merged: git.merges.map((m) => m.head),
    }).toMatchObject({
      pendingWhileAway: true,
      asked: [run.id],
      branches: { workspace: `vibem/run-${run.id}` },
      merged: [`vibem/run-${run.id}`],
    });
  });
});
