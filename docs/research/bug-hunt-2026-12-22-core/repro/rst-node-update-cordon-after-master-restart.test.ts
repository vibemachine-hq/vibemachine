// VM-2222 (core bug hunt 2026-12-22): a `node.update` job (by hand, or automatic: `follow_master` is the default channel)
// cordons its node (`image_update`) and waits for the node's active runs, up to hours. When the master restarts
// meanwhile, nothing lifts the cordon: a crash fails the job without its runner (max_attempts 1), a shutdown queues it
// again and it runs in onReady, before the node can have reconnected, and fails "is not connected". VM-1801 fixed the
// same for the older `auto_update` cordon only. Expected: a node is cordoned for an update only while one is running
// (nodes/problems.ts: "it is uncordoned when the update ends"). The cordon of a machine update plan (`update_plan`) has
// the same gap after a crash: only the `finally` of the call that set it lifts it.
import type { Job, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { until, within } from './node-harness.js';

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
  app = await master();
  await app.listen({ port, host: '127.0.0.1' });
  await until(() => agent.state === 'connected');
};
/** An update that is still going on may keep the cordon; one that ended may not. */
const state = () => {
  const active = ['queued', 'running'].includes(job().status);
  return { update: active ? 'going on' : 'ended', node: active ? 'cordoned' : node().status };
};

describe('VM-2222 a node update while the master restarts', () => {
  it('control: an update that fails without a restart gives its node back', async () => {
    await updateWaits();
    // The run ends; this node cannot replace itself, so the update fails.
    db.repos.runs.update(row.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    await until(() => job().status === 'failed', 8000);
    expect(state()).toEqual({ update: 'ended', node: 'ready' });
  });

  it('a master shutdown during the wait does not leave the node cordoned without an update', async () => {
    await updateWaits();
    await app.close();
    await startAgain();
    await within(() => job().status === 'failed', 3000);
    expect([
      { update: 'going on', node: 'cordoned' },
      { update: 'ended', node: 'ready' },
    ]).toContainEqual(state());
  });

  it('nor does a master crash during the wait', async () => {
    await updateWaits();
    const before = job();
    await app.close();
    // What a killed master leaves: the job `running` in its first attempt.
    db.repos.jobs.transition(before.id, ['queued'], { status: 'running', attempts: before.attempts });
    await startAgain();
    await within(() => job().status === 'failed', 3000);
    expect([
      { update: 'going on', node: 'cordoned' },
      { update: 'ended', node: 'ready' },
    ]).toContainEqual(state());
  });

  it('nor does a crash during a machine update plan', async () => {
    db.repos.runs.update(row.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    await app.close();
    // What a killed master leaves (NodeUpdatePlans.apply); the plan is a running call, so no process goes on with it.
    db.repos.nodes.setState(node().id, { status: 'cordoned', cordon_reason: 'update_plan' });
    await startAgain();
    await within(() => node().status === 'ready', 1500);
    expect({ status: node().status, cordon: node().cordon_reason ?? null }).toEqual({ status: 'ready', cordon: null });
  });
});
