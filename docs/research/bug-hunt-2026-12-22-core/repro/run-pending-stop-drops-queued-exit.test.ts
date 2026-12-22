// VM-2222 (core bug hunt 2026-12-22): a run ends on its node while the channel is down (its `run.exit` waits in the
// node's outbox, its branch is pushed) and a stop is pending on it (VM-2014). At the reconnect the master sends the
// `run.stop` before `welcome`; the node answers "not active" and sends the queued exit only after `welcome`. When the
// master reads that answer first it ends the run "(not running on its node)" and drops the exit: the pushed branch is
// never merged. Expected (SPEC §17.19, VM-2014; VM-630): the exit decides, its branch is merged.
// The last two tests use a real master, a real NodeAgent in a process of its own and a TCP relay with the latency of a
// remote link (40 ms one way; at 15 ms 3 of 5 rounds lost the branch, at 0, 1 and 5 ms none: the master is still busy
// with `hello` then and reads answer and exit together).
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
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
import { freeTestPort, listenOnTestPort } from '../../../../packages/master/test/ports.js';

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
        stopRun: () => (connected ? Promise.resolve(false) : Promise.reject(new Error('node pi is not connected'))),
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

describe('a real master and a real node agent (own process) over a link with 40 ms latency', () => {
  const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
  let app: FastifyInstance;
  let db: MasterDatabase;
  let git: FakeGitProvider;
  let project: Project;
  let nodeId: string;
  let state = '';
  let node: ChildProcess;
  let relay: ChildProcess;

  beforeEach(async () => {
    db = memoryDb();
    git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens: new TokenService({ repos: db.repos }),
      git,
    });
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: git.repos.get('alpha-workspace')!.cloneUrl,
    } as never);
    const relayPort = await freeTestPort();
    relay = fork(here('latency-relay.mjs'), [String(relayPort), String(port), '40']);
    await new Promise((r) => relay.once('message', r));
    const join = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({
      master: `http://127.0.0.1:${port}`,
      joinToken: join.secret,
      name: 'pi',
      hello: nodeHello(),
    });
    state = '';
    node = fork(here('run-pending-stop-node-process.ts'), [`http://127.0.0.1:${relayPort}`, joined.token], {
      execArgv: [
        ...['--import', here('ts-hooks.mjs')],
        ...['--conditions=@vibem/source', '--experimental-transform-types', '--no-warnings'],
      ],
    });
    node.on('message', (m: { state: string }) => (state = m.state));
    await until(() => state === 'connected', 20_000);
    nodeId = db.repos.nodes.list()[0]!.id;
  }, 30_000);
  afterEach(async () => {
    node?.kill('SIGKILL');
    relay?.kill('SIGKILL');
    await app?.close();
    db?.close();
  });

  /** The channel drops, the session ends meanwhile (pushed), someone presses Stop or not, the node comes back. */
  async function round(stop: boolean) {
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: nodeId,
    } as never) as Run;
    node.send({ active: run.id });
    node.send({ drop: true });
    await until(() => state !== 'connected' && !app.nodes!.connected(nodeId));
    node.send({ exit: exitOf(run) });
    if (stop) {
      const authorization = `Bearer ${new TokenService({ repos: db.repos }).create({ scope: 'owner' }).secret}`;
      await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${run.id}/stop`,
        headers: { authorization },
        payload: {},
      });
      expect((db.repos.runs.get(run.id) as Run).stamps.stop_pending).toBeDefined();
    }
    await until(() => (db.repos.runs.get(run.id) as Run).status !== 'running');
    await until(() => state === 'connected');
    await until(() => git.merges.some((m) => m.head === `vibem/run-${run.id}`), 1000);
    const ended = db.repos.runs.get(run.id) as Run;
    return { reason: ended.reason, merged: git.merges.some((m) => m.head === `vibem/run-${run.id}`) };
  }

  it('control: without a pending stop the queued exit merges the branch', async () => {
    expect(await round(false)).toEqual({ reason: 'agent finished', merged: true });
  }, 30_000);

  it('merges the branch of a run that ended while its node was away and a stop was pending (5 rounds)', async () => {
    const rounds: { reason: string | null; merged: boolean }[] = [];
    for (let i = 0; i < 5; i++) rounds.push(await round(true));
    expect(rounds.filter((r) => !r.merged)).toEqual([]);
  }, 60_000);
});
