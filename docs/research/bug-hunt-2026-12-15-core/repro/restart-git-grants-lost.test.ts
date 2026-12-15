// VM-1993: a run's git grants live only in the master's memory and a master restart drops them while the run goes on
// on its node. (1) NodeRunDispatcher.gitEnv: a node that re-adopts the run after the master restarted (VM-1661) gets
// an env without VIBEM_GIT_PUSH_TOKEN/ORIGIN/USER, so its post-run push has no credentials. (2) GitReadProxy.grants:
// the node token of SSH (and GitHub App) repos answers 401. Expected: SPEC §4.2 "It outlives the run's own tokens for
// post-run git and later salvage (6 h …)" and §6.1 step 4 (a re-adopted run is pushed by post-run git as usual).
import type { Project, Run } from '@vibem/shared';
import { Redactor } from '../../../../packages/shared/src/index.js';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { GitReadProxy, NODE_PROXY_TOKEN_ENV } from '../../../../packages/master/src/git/read-proxy.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps) await a.close();
  apps = [];
  mdb.close();
});

it('a run re-adopted by its node after a master restart still gets git credentials for its post-run push', async () => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  const git = new FakeGitProvider();
  await git.createRepo({ name: 'alpha-workspace' } as never);
  const remote = git.repos.get('alpha-workspace')!.cloneUrl;
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote,
  } as never);
  const nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  const runs = new RunService({ db: mdb, repos: mdb.repos, events });
  // One master process: its dispatcher and its git read proxy (app.ts builds both once per process).
  const master = () =>
    new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor: new Redactor(),
      git,
      readProxy: new GitReadProxy(),
    });
  const before = master();
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    node_id: nodeId,
  } as never) as Run;
  await before.start(run);
  before.onStatus(nodeId, { type: 'run.status', run_id: run.id, status: 'running', at: new Date().toISOString(), image: null });
  const adopt = { id: run.id, project_id: project.id, node_id: nodeId, adopt: true };
  // Control: a node restart while the same master runs — the re-adopted run gets the node's git credentials.
  expect(before.sessionEnv(adopt)).toMatchObject({
    VIBEM_GIT_USER: expect.any(String),
    VIBEM_GIT_ORIGIN: new URL(remote).origin,
    VIBEM_GIT_PUSH_TOKEN: expect.any(String),
  });

  // The master restarts (a new process on the same database); the run goes on on its node, whose agent restarts later
  // (the node update after the master update, VM-1661) and asks for the run's env with `adopt`.
  const after = master();
  expect(mdb.repos.runs.get(run.id)?.status).toBe('running');
  const env = after.sessionEnv(adopt);
  // The node's gitCredentials(env) needs user, origin and a token; without them post-run git pushes anonymously.
  expect(env).toMatchObject({
    VIBEM_GIT_USER: expect.any(String),
    VIBEM_GIT_ORIGIN: new URL(remote).origin,
    VIBEM_GIT_PUSH_TOKEN: expect.any(String),
  });
});

it('the node token of an SSH repo still works for the post-run push after a master restart', async () => {
  mdb = memoryDb();
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote: 'ssh://git@gitea.example.com/team/app.git',
  } as never);
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
  } as never) as Run;
  const tokens = new TokenService({ repos: mdb.repos });
  const start = async () => {
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
    });
    await app.ready();
    apps.push(app);
    return app;
  };
  const proxyOf = (app: FastifyInstance) =>
    (app as unknown as { runs: { dispatcher: { opts: { readProxy: GitReadProxy } } } }).runs.dispatcher.opts.readProxy;
  const first = await start();
  // The node asks for the run's env at its start (secrets.request over its channel): it holds the node token.
  const nodes = (first as unknown as { nodes: { opts: { sessionSecrets: (...args: unknown[]) => Promise<unknown> } } }).nodes;
  const env = (await nodes.opts.sessionSecrets(node.id, run.id, { secure: true })) as Record<string, string>;
  const token = env[NODE_PROXY_TOKEN_ENV];
  expect(token, 'the node got its proxy token').toMatch(/^vgn_/);
  expect(proxyOf(first).access(token!)).toMatchObject({ runId: run.id, node: true });

  // The master restarts while the run goes on; at its end the node pushes the run branch through the proxy with the
  // token it holds (the node asks for no new env for a running run).
  await first.close();
  apps = [];
  const second = await start();
  const basic = `Basic ${Buffer.from(`vibem-run:${token}`).toString('base64')}`;
  const res = await second.inject({
    method: 'GET',
    url: '/git-proxy/app.git/info/refs?service=git-receive-pack',
    headers: { authorization: basic },
  });
  // 401 = git asks for credentials: the node's post-run push of the run branch fails and the work is not merged.
  expect(res.statusCode, 'the proxy answer to the node token after the restart').not.toBe(401);
  expect(proxyOf(second).access(token!), 'the grant survives the restart').toBeDefined();
});

it("a running dev run's own push through the proxy (vibem task review) still works after a master restart", async () => {
  // Any provider: the node points the session repos' push URL at the proxy (VM-806) and `vibem task review` pushes the
  // run branch there with VIBEM_GIT_READ_TOKEN before the per-task merge (VM-1604 step 3).
  mdb = memoryDb();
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
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
  } as never) as Run;
  const tokens = new TokenService({ repos: mdb.repos });
  const start = async () => {
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
    });
    await app.ready();
    apps.push(app);
    return app;
  };
  type Dispatcher = {
    opts: { readProxy: GitReadProxy };
    issueGitCredentials(run: Run, payload: object): Promise<void>;
    sessionEnv(run: object): Record<string, string>;
  };
  const dispatcherOf = (app: FastifyInstance) => (app as unknown as { runs: { dispatcher: Dispatcher } }).runs.dispatcher;
  const first = await start();
  // What NodeRunDispatcher.startOnNode does at dispatch: the run's git env, read/push token of the proxy included.
  await dispatcherOf(first).issueGitCredentials(run, {
    project_slug: 'alpha',
    branch: `vibem/run-${run.id}`,
    repos: [{ name: 'workspace', role: 'workspace', remote: git.repos.get('alpha-workspace')!.cloneUrl }],
  });
  const env = dispatcherOf(first).sessionEnv({ id: run.id, project_id: project.id, node_id: node.id });
  const token = env.VIBEM_GIT_READ_TOKEN;
  expect(token, 'the run got its proxy token').toMatch(/^vgr_/);
  expect(dispatcherOf(first).opts.readProxy.access(token!)).toMatchObject({
    runId: run.id,
    push: { branch: `vibem/run-${run.id}` },
  });

  await first.close();
  apps = [];
  const second = await start();
  const res = await second.inject({
    method: 'GET',
    url: '/git-proxy/workspace.git/info/refs?service=git-receive-pack',
    headers: { authorization: `Basic ${Buffer.from(`vibem-run:${token}`).toString('base64')}` },
  });
  // 401: `git push origin HEAD:vibem/run-<id>` fails, so `vibem task review` throws for every task until the run ends.
  expect(res.statusCode, "the proxy answer to the run's token after the restart").not.toBe(401);
});
