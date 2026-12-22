// VM-2222 (core bug hunt 2026-12-22): the pipeline jobs start in the master's onReady, before any node can have
// reconnected. Every pipeline run that waits in the queue, or that VM-1025 put back there (`resume_after_restart`),
// starts at once and its node step fails: "no connected node can run pipeline node steps". Expected (SPEC §17.45.5,
// VM-1025): the interrupted run "continues on the restarted master"; a queued run gets its turn after the restart.
// Worst case: the resumed step is a health check with `on_failure: rollback`; the restart rolls back a good deploy.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { NodeScriptRunMessage, PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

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
        running.get(id)?.();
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

const pipeline = async (extra: string) => {
  const p = await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `name: ship
steps:
  - name: deploy
    target: {node: {}}
    run: ./deploy.sh
${extra}`,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
};
const startRun = async () => {
  const r = await call('POST', '/pipelines/ship/run?project=shop', {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body as unknown as PipelineRun;
};
/** Stops the master, starts it again on the same port and waits until the node is back. */
async function restart() {
  await app!.close();
  await until(() => agent!.state !== 'connected');
  app = await master();
  await app.listen({ port, host: '127.0.0.1' });
  await until(() => agent!.state === 'connected');
}

describe('pipeline runs waiting while the master restarts', () => {
  it('control: with the node connected the next queued run starts when the first one ends', async () => {
    await pipeline('');
    await startRun();
    const second = await startRun();
    expect(second.status).toBe('queued');
    await until(() => started.length > 0);
    running.get(started[0]!.id)!();
    await until(() => started.length > 1);
    expect(db.repos.pipelineRuns.get(second.id)?.status).toBe('running');
  });

  it('a run that waits in the queue still runs after the restart', async () => {
    await pipeline('');
    await startRun();
    await until(() => started.length > 0);
    const second = await startRun();
    expect(second.status).toBe('queued');
    await restart();
    await until(() => started.length > 1, 1500);
    const run = db.repos.pipelineRuns.get(second.id)!;
    expect({ status: run.status, error: run.error }).toEqual({ status: 'running', error: null });
  });

  it('a run interrupted in a resume_after_restart step on a node continues after the restart', async () => {
    await pipeline('    resume_after_restart: true\n');
    const r = await startRun();
    await until(() => started.length > 0);
    await restart();
    await until(() => started.length > 1, 1500);
    const run = db.repos.pipelineRuns.get(r.id)!;
    expect({ status: run.status, error: run.error }).toEqual({ status: 'running', error: null });
  });

  it('a restart during the health check does not roll back the deploy', async () => {
    // Deploy and rollback are calls of a deploy hook from the master, so they need no node; the check runs on one.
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
      const p = await call('POST', '/pipelines', {
        project: 'shop',
        yaml: `name: ship
steps:
  - {name: deploy, target: {http: {method: POST, url: "http://127.0.0.1:${hook}/deploy", expect_status: [200]}}}
  - name: check
    target: {node: {}}
    run: ./check.sh
    resume_after_restart: true
    on_failure: rollback
rollback_steps:
  - {name: restore, target: {http: {method: POST, url: "http://127.0.0.1:${hook}/rollback", expect_status: [200]}}}
`,
      });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      await startRun();
      await until(() => started.length > 0);
      expect(calls).toEqual(['/deploy']);
      await restart();
      await until(() => started.length > 1 || calls.length > 1, 1500);
      expect(calls).toEqual(['/deploy']);
    } finally {
      server.close();
    }
  });
});
