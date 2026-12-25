// A pipeline step on a node and the connection it was sent over (VM-2258, after VM-1152): a master shutdown stops the
// step before it closes the node sockets, and the node stops the scripts of a connection that ended, before it starts
// the next one. A retry, a rollback or a rerun never runs beside the deploy it replaces (SPEC §17.45.2, §17.45.5).
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { NodeScriptRunMessage, PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const until = async (what: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

type Script = NodeScriptRunMessage['script'];
let app: FastifyInstance | undefined;
let db: MasterDatabase;
let agent: NodeAgent | undefined;
let owner: string;
let tokens: TokenService;
let vault: SecretVault;
let port: number;
let started: Script[];
let stopped: string[];
/** Scripts still running on the node (the fake node ends one only when it is told to stop). */
let running: Map<string, () => void>;
/** How long the fake container takes to stop. */
let stopMs: number;

const call = async (method: string, url: string, payload?: object) => {
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

/** A master on the test's database (again after a shutdown = a restart). */
const master = () =>
  buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    vault,
  });

beforeEach(async () => {
  db = memoryDb();
  started = [];
  stopped = [];
  running = new Map();
  stopMs = 0;
  tokens = new TokenService({ repos: db.repos });
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  owner = tokens.create({ scope: 'owner' }).secret;
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await master();
  port = await listenOnTestPort((p) => app!.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const join = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: join.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: [] }),
    heartbeat: () => ({ cpu: 1 }),
    runs: {
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(false),
      script: (spec) => {
        started.push(spec);
        return new Promise((resolve) =>
          running.set(spec.id, () => {
            running.delete(spec.id);
            resolve({
              exit_code: 143,
              output: '',
              truncated: false,
              timed_out: false,
              oom: false,
              duration_ms: 1,
              stopped: true,
            });
          }),
        );
      },
      stopScript: (id) => {
        stopped.push(id);
        setTimeout(() => running.get(id)?.(), stopMs);
        return Promise.resolve({ stopped: true });
      },
      releaseScriptWorkspace: () => Promise.resolve({ released: true }),
    },
    initialBackoffMs: 50,
    maxBackoffMs: 50,
  });
  agent.start();
  await until(() => agent!.state === 'connected' && db.repos.nodes.list()[0]?.status === 'ready');
});
afterEach(async () => {
  agent?.stop();
  await app?.close();
  db.close();
});

/** The channel drops for a moment; the node's scripts run on and it reconnects after 50 ms. */
async function dropConnection() {
  (agent as unknown as { ws: { close(): void } }).ws.close();
  await until(() => agent!.state !== 'connected');
  await until(() => agent!.state === 'connected');
}

async function startDeploy(extra = '', tail = ''): Promise<PipelineRun> {
  const p = await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `name: ship
steps:
  - name: deploy
    target: {node: {}}
    run: ./deploy.sh
${extra}${tail}`,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const r = await call('POST', '/pipelines/ship/run?project=shop', {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  await until(() => started.length > 0);
  expect(started).toHaveLength(1);
  return r.body as unknown as PipelineRun;
}

describe('a master shutdown while a pipeline step runs on a node', () => {
  /**
   * The master does not wait for the node to carry out the stop: on a busy machine the shutdown is over before the
   * node has read it (VM-2946). The fake node ends a script only when it is told to.
   */
  const deployStopped = () => until(() => running.size === 0);

  it('control: a cancel stops the step on its node', async () => {
    const r = await startDeploy();
    const c = await call('POST', `/pipeline-runs/${r.id}/cancel`, {});
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await until(() => stopped.length > 0, 2000);
    expect(stopped).toEqual([started[0]!.id]);
  });

  it('the shutdown stops the step on its node too', async () => {
    const r = await startDeploy();
    await app!.close();
    app = undefined;
    await deployStopped();
    expect(db.repos.pipelineRuns.get(r.id)?.status).toBe('failed');
    expect({ stopped, stillRunning: [...running.keys()] }).toEqual({ stopped: [started[0]!.id], stillRunning: [] });
  });

  it('the shutdown does not start the rollback while the deploy runs on', async () => {
    // Somebody follows the run (`vibem pipeline run ship --wait`): the open request holds the shutdown between the two
    // steps, so the failed step is handled like a failed deploy. The rollback is a call from the master (no node). An
    // interrupted run may only fail (§17.45.5, VM-988).
    const calls: string[] = [];
    const server = createServer((req, res) => {
      calls.push(req.url ?? '');
      res.end('ok');
    });
    const hook = await listenOnTestPort(
      (p) =>
        new Promise<void>((ok, fail) => {
          server.once('error', fail);
          server.listen(p, '127.0.0.1', () => ok());
        }),
    );
    try {
      const run = await startDeploy(
        '    on_failure: rollback\n',
        `rollback_steps:
  - {name: back, target: {http: {method: POST, url: "http://127.0.0.1:${hook}/rollback", expect_status: [200]}}}
`,
      );
      const body = JSON.stringify({ kind: 'pipeline_run', id: run.id, timeout_s: 3 });
      const waiting = new Promise<void>((done) => {
        const req = request(
          {
            port,
            host: '127.0.0.1',
            agent: false,
            method: 'POST',
            path: '/api/v1/wait',
            headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
          },
          (res) => res.resume().once('close', done),
        );
        req.once('error', () => done());
        req.end(body);
      });
      await new Promise((res) => setTimeout(res, 200));
      await app!.close();
      app = undefined;
      await waiting;
      await deployStopped();
      expect({ rollback: calls, deployStillRunning: running.size > 0 }).toEqual({
        rollback: [],
        deployStillRunning: false,
      });
    } finally {
      server.close();
    }
  });
});

describe('the node connection drops for a moment while a pipeline step runs on it', () => {
  it('a retry does not run the deploy a second time beside the first attempt', async () => {
    await startDeploy('    retries: 1\n    retry_delay_seconds: 1\n');
    await dropConnection();
    await until(() => started.length > 1);
    expect(started).toHaveLength(2);
    // Both attempts even share one checkout on the node (VM-1152).
    expect(started[1]!.workspace_key).toBe(started[0]!.workspace_key);
    expect({ runningAtOnce: running.size, stopped }).toEqual({ runningAtOnce: 1, stopped: [started[0]!.id] });
  });

  it('the next script waits until the container of the lost connection has stopped', async () => {
    stopMs = 2000;
    // The node gets the retry after 1 s, while the first attempt's container is still stopping.
    await startDeploy('    retries: 1\n    retry_delay_seconds: 1\n');
    await dropConnection();
    const attempts = () => db.repos.pipelineRuns.list(db.repos.pipelines.list()[0]!.id)[0]!.steps[0]!.attempts;
    await until(() => attempts() === 2);
    expect({ attempts: attempts(), started: started.length, running: running.size }).toEqual({
      attempts: 2,
      started: 1,
      running: 1,
    });
    await until(() => started.length > 1);
    expect({ started: started.length, running: running.size }).toEqual({ started: 2, running: 1 });
    expect(running.has(started[1]!.id)).toBe(true);
  });

  it('a rollback does not run beside the deploy it rolls back', async () => {
    await startDeploy(
      '    on_failure: rollback\n',
      `  - name: check
    target: {node: {}}
    run: ./check.sh
rollback_steps:
  - name: back
    target: {node: {}}
    run: sleep 1; ./rollback.sh
`,
    );
    await dropConnection();
    await until(() => started.length > 1, 3000);
    const run = db.repos.pipelineRuns.list(db.repos.pipelines.list()[0]!.id)[0]!;
    expect({
      deployStep: run.steps[0]!.status,
      rollbackStarted: run.steps.find((s) => s.name === 'back')!.status !== 'pending',
      deployStillRunning: running.has(started[0]!.id),
    }).toEqual({ deployStep: 'failed', rollbackStarted: true, deployStillRunning: false });
  });
});
