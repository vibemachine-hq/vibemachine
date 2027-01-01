// A master restart during a node update does not leave the node cordoned (VM-2260), with a real master and node agent:
// after a shutdown the queued job goes on once the node is back, after a crash the master lifts the cordon at its start.
import type { Job, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { holdPort, listenAgain, listenOnTestPort } from './ports.js';

const until = (cond: () => boolean, timeout = 8000) =>
  vi.waitFor(() => expect(cond()).toBe(true), { timeout, interval: 5 });

let app: FastifyInstance;
let db: MasterDatabase;
let agent: NodeAgent;
let tokens: TokenService;
let owner: string;
let port: number;
let row: Run;

/** A master on a published image, one build ahead of its node. */
const master = () =>
  buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    buildInfo: {
      version: '0.4.0',
      commit: 'b'.repeat(40),
      dirty: false,
      built_at: '2026-12-22T00:00:00.000Z',
      image: 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0',
    } as never,
  });

beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await master();
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  const { token } = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  // A session the node cannot re-adopt (no `adoptable_runs` in its heartbeat): the update waits for its end.
  row = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: db.repos.nodes.list()[0]!.id,
  } as never) as Run;
  agent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), build_commit: 'a'.repeat(40), active_runs: [row.id] }),
    heartbeat: () => ({ cpu: 1 }),
    initialBackoffMs: 50,
    maxBackoffMs: 50,
  });
  agent.start();
  await until(() => agent.state === 'connected' && node().status === 'ready');
});
afterEach(async () => {
  agent.stop();
  await app.close();
  db.close();
});

const node = () => db.repos.nodes.list()[0]!;
const job = () => db.repos.jobs.list({ kind: 'node.update' })[0] as Job;
/** The update is queued and waits, its node cordoned, for the active run. */
async function updateWaits() {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/nodes/${node().id}/image-update`,
    headers: { authorization: `Bearer ${owner}` },
    payload: {},
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  await until(() => node().status === 'cordoned');
  expect({ cordon: node().cordon_reason, job: job().status }).toEqual({ cordon: 'image_update', job: 'running' });
}
const startAgain = async () => {
  // Another vitest worker would take the free port while the master is down (VM-3167).
  const release = await holdPort(port);
  app = await master();
  await release();
  await listenAgain(app, port);
  await until(() => agent.state === 'connected');
};
const state = () => ({ update: job().status, node: node().status, cordon: node().cordon_reason ?? null });
const endRun = () => db.repos.runs.update(row.id, { status: 'succeeded', ended_at: new Date().toISOString() });

describe('a node update while the master restarts (VM-2260)', () => {
  it('after a shutdown the update waits for its node, goes on and gives the node back when it ends', async () => {
    await updateWaits();
    await app.close();
    expect(job().status).toBe('queued');
    await startAgain();
    // Still the same update, waiting for the active run a second time.
    const waits = () => db.repos.jobs.logs(job().id).filter((l) => l.line.includes('waiting for 1 active run'));
    await until(() => waits().length === 2);
    expect(state()).toEqual({ update: 'running', node: 'cordoned', cordon: 'image_update' });
    // The run ends; this node cannot replace itself, so the update fails.
    endRun();
    await until(() => job().status === 'failed');
    expect(state()).toEqual({ update: 'failed', node: 'ready', cordon: null });
  });

  it('after a crash the update has failed and the node is ready', async () => {
    await updateWaits();
    const before = job();
    await app.close();
    // What a killed master leaves: the job `running` in its first attempt.
    db.repos.jobs.transition(before.id, ['queued'], { status: 'running', attempts: before.attempts });
    await startAgain();
    expect(state()).toEqual({ update: 'failed', node: 'ready', cordon: null });
  });

  it('after a crash during a machine update plan the node is ready', async () => {
    endRun();
    await app.close();
    db.repos.nodes.setState(node().id, { status: 'cordoned', cordon_reason: 'update_plan' });
    await startAgain();
    expect({ status: node().status, cordon: node().cordon_reason ?? null }).toEqual({ status: 'ready', cordon: null });
  });
});
