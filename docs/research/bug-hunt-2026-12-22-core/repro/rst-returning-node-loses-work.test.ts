// VM-2222 (core bug hunt 2026-12-22): a node cut off longer than the grace (10 min) comes back with its sessions alive.
// The master ended them `lost` and revoked their git tokens; at the hello it has them killed (VM-4). The node then does
// its normal post-run git with the revoked token: the push gets a 401, the session dir is removed, the work is gone.
// Expected (VM-155, owner 2026-11-30: work of a lost run "is not lost"; its scope: "on node start and when the master
// marks a run lost while its node is alive"): the node salvages it with fresh credentials, as after a node restart
// (the control). Real master, node agent, run executor, workspace manager and git; the containers are fakes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { join } from 'node:path';
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { defaultWebSocketFactory, type WebSocketLike } from '../../../../packages/node/src/agent.js';
import type { RunChannel, RunExecutor } from '../../../../packages/node/src/runs.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import { WorkspaceManager } from '../../../../packages/node/src/workspace.js';
import { gitSeeds } from '../../../../packages/node/test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../../../../packages/node/test/http-git.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { runGitTokenNames } from '../../../../packages/master/src/runs/dispatch.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { Containers, die, init, repo, run, text, until, within, world, type World } from './node-harness.js';

const seeds = gitSeeds();
afterAll(() => seeds.cleanup());
const BACK = { username: 'x', password: 'back' }; // secret-scan: allow (fake)

let w: World;
let app: FastifyInstance;
let db: MasterDatabase;
let git: FakeGitProvider;
let backend: HttpGitServer;
let front: Server;
let origin: string;
let row: Run;
let url: string;
let token: string;
let offset: number;
let cut: boolean;
let socket: WebSocketLike | undefined;
const agents: NodeAgent[] = [];

/** The git server accepts the tokens the provider has issued and not revoked. */
const valid = (header: string) => {
  const [user, pass] = Buffer.from(header.replace(/^Basic /, ''), 'base64').toString().split(':');
  return [...(git.principals.get(user!)?.tokens.values() ?? [])].includes(pass!);
};

beforeEach(async () => {
  offset = 0;
  cut = false;
  w = await world();
  const remotes = join(w.tmp, 'remotes');
  mkdirSync(remotes);
  seeds.copy(remotes, 'ws', { 'README.md': 'seed\n' });
  await listenOnTestPort(async (p) => {
    backend = await startHttpGit(remotes, p, BACK);
  });
  front = createServer((req, res) => {
    if (!req.headers.authorization || !valid(req.headers.authorization)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const auth = `Basic ${Buffer.from(`${BACK.username}:${BACK.password}`).toString('base64')}`;
    const up = request(
      `${backend.url}${req.url}`,
      { method: req.method, headers: { ...req.headers, authorization: auth } },
      (r) => {
        res.writeHead(r.statusCode ?? 500, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(up);
  });
  const gitPort = await listenOnTestPort(
    (p) =>
      new Promise<void>((ok, no) => {
        front.once('error', no);
        front.listen(p, '127.0.0.1', () => ok());
      }),
  );
  origin = `http://127.0.0.1:${gitPort}`;

  db = memoryDb();
  git = new FakeGitProvider();
  await git.createRepo({ name: 'ws' } as never);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens: new TokenService({ repos: db.repos }),
    git,
    now: () => Date.now() + offset,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;
  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: `${origin}/ws.git`,
  } as never);
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  token = (await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() })).token;
  row = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'queued',
    node_id: db.repos.nodes.list()[0]!.id,
  } as never) as Run;
});
afterEach(async () => {
  for (const a of agents.splice(0)) a.stop();
  await app.close();
  db.close();
  await new Promise((r) => front.close(r));
  await backend.close();
  await w.close();
});

const run$ = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const onRemote = (sha: string) => {
  try {
    run$(join(w.tmp, 'remotes', 'ws.git'), 'cat-file', '-e', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

/** A node process: the run executor on the shared data dir and its agent; `creds` = the run's git tokens at its start. */
async function node(boxes: Containers, creds?: Record<string, string>) {
  const ex: RunExecutor = w.executor(boxes, {
    workspace: new WorkspaceManager(join(w.tmp, 'nodes'), undefined, { protocols: ['http'] }) as never,
  });
  const agent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: ex.activeRuns() }),
    heartbeat: () => ({ cpu: 1 }),
    runs: ex,
    spool: new TranscriptSpool(join(w.tmp, 'spool')),
    connect: (to, headers) => {
      if (cut) throw new Error('network is down');
      return (socket = defaultWebSocketFactory(to, headers));
    },
    initialBackoffMs: 20,
    maxBackoffMs: 20,
  });
  agents.push(agent);
  const channel: RunChannel = !creds
    ? agent
    : {
        // Without the master's git proxy the node clones the session itself: no container here could.
        requestSecrets: () => Promise.resolve({ VIBEM_TOKEN: 'vbm_run_token', ...creds }), // secret-scan: allow (fake)
        runEvent: (id, line, events) => agent.runEvent(id, line, events),
        closeRun: (id) => agent.closeRun(id),
        reportRun: (m) => agent.reportRun(m),
      };
  ex.attach(channel);
  agent.start();
  await until(() => agent.state === 'connected', 5000, 'connected');
  return { ex, agent };
}

/** A session with one commit; then the network is cut for longer than the grace and the master gives the run up. */
async function lostRun() {
  const { username, token: push } = await git.issueScopedToken({
    principal: 'alpha',
    repos: [{ name: 'ws', access: 'write' }],
    tokenName: runGitTokenNames(row.id).push,
    scope: 'write',
  } as never);
  const boxes = new Containers();
  const one = await node(boxes, {
    VIBEM_GIT_USER: username,
    VIBEM_GIT_TOKEN: push,
    VIBEM_GIT_PUSH_TOKEN: push,
    VIBEM_GIT_ORIGIN: origin,
  });
  db.repos.runs.update(row.id, { status: 'running' });
  await one.ex.start(
    run({
      id: row.id,
      project_id: row.project_id,
      branch: `vibem/run-${row.id}`,
      repos: [{ ...repo, remote: `${origin}/ws.git` }],
    }),
  );
  await until(() => boxes.boxes.size === 1, 8000, 'session started');
  boxes.print('c1', init(), text('working'));
  const sessionDir = join(w.tmp, 'nodes', 'alpha', 'sessions', row.id);
  const ws = join(sessionDir, 'ws');
  writeFileSync(join(ws, 'feature.txt'), 'hours of work\n');
  run$(ws, 'add', '-A');
  run$(ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feat: the work');
  const sha = run$(ws, 'rev-parse', 'HEAD');
  await until(() => db.repos.nodes.list()[0]!.last_heartbeat !== null, 5000, 'heartbeat');
  cut = true;
  socket!.close();
  await until(() => !app.nodes!.connected(row.node_id!), 5000, 'the drop');
  expect((db.repos.runs.get(row.id) as Run).status).toBe('running');
  offset = 20 * 60_000;
  app.nodes!.sweep();
  expect((db.repos.runs.get(row.id) as Run).status).toBe('lost');
  return { ...one, boxes, sha, sessionDir };
}
const saved = (s: { sha: string; sessionDir: string }) => ({
  workSaved: onRemote(s.sha) || existsSync(s.sessionDir),
});

describe('VM-2222 a run given up as lost while its node was cut off', () => {
  it('control: when the node process was restarted meanwhile, the next one salvages the work', async () => {
    const s = await lostRun();
    s.agent.stop();
    die(s.ex, s.boxes);
    s.boxes.boxes.clear();
    cut = false;
    const next = await node(s.boxes);
    await next.ex.reapOrphans();
    await until(() => !existsSync(s.sessionDir), 8000, 'salvaged');
    expect(onRemote(s.sha)).toBe(true);
  });

  it('when the same node process comes back, the work is saved too', async () => {
    const s = await lostRun();
    cut = false;
    await until(() => !s.ex.activeRuns().includes(row.id), 8000, 'the master stopped the session');
    await within(() => onRemote(s.sha), 1500);
    expect(saved(s)).toEqual({ workSaved: true });
  });
});
