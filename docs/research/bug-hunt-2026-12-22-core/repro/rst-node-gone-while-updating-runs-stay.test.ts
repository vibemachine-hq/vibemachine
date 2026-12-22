// VM-2222 (core bug hunt 2026-12-22): a node that goes away has its active runs given up after 10 minutes, so their
// tasks go on elsewhere (SPEC §3.3, VM-4; VM-1278 for a node the owner cordoned). The sweep leaves the master's own
// cordons out (`protocol_mismatch`, `image_update`, `auto_update`, `update_plan`): such a node never becomes
// `unreachable`, and only the runs of an `unreachable` node are given up. So the runs of a node that dies during its
// update, or that an updated master refuses, stay `running` until the node is back; the owner's Stop waits for the node
// too (VM-2014: "a node past the unreachable grace loses its runs anyway"). Expected: given up after the same 10
// minutes. Real master, real node agent; only the clock is moved.
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { defaultWebSocketFactory } from '../../../../packages/node/src/agent.js';
import { PROTOCOL_VERSION } from '../../../../packages/shared/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { until } from './node-harness.js';

const HOUR = 3_600_000;
let app: FastifyInstance;
let db: MasterDatabase;
let agent: NodeAgent;
let owner: string;
let row: Run;
let ahead: number;
let proto: number;

const node = () => db.repos.nodes.list()[0]!;
const state = () => ({ node: node().status, cordon: node().cordon_reason ?? null, run: db.repos.runs.get(row.id)!.status });
/** The master's sweep, as its timer calls it, an hour after the node was last heard of. */
const anHourLater = () => {
  ahead += HOUR;
  app.nodes!.sweep();
  app.nodes!.sweep();
};

beforeEach(async () => {
  ahead = 0;
  proto = PROTOCOL_VERSION;
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    now: () => Date.now() + ahead,
    buildInfo: {
      version: '0.4.0',
      commit: 'b'.repeat(40),
      dirty: false,
      built_at: '2026-12-22T00:00:00.000Z',
      image: 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0',
    } as never,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  const { token } = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  row = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node().id,
  } as never) as Run;
  agent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), build_commit: 'a'.repeat(40), active_runs: [row.id] }),
    // A Docker run: the restarted node takes it over, so an update does not wait for it (VM-1661).
    heartbeat: () => ({ cpu: 1, adoptable_runs: [row.id] }),
    // The update's swap: the old container goes. In these tests the new one never comes up (power cut, broken disk).
    selfUpdate: (input) => {
      setTimeout(() => agent.stop(), 20);
      return Promise.resolve({ from_image: 'old', to_image: input.image, container: 'vibem-node', helper: 'h' } as never);
    },
    connect: (to, headers) => {
      const ws = defaultWebSocketFactory(to, headers);
      const send = ws.send.bind(ws);
      ws.send = (data: string) => send(data.replace(/"proto":\d+/, `"proto":${proto}`));
      return ws;
    },
    initialBackoffMs: 50,
    maxBackoffMs: 50,
  });
  agent.start();
  await until(() => agent.state === 'connected' && !!node().last_heartbeat?.adoptable_runs, 5000, 'the node is there');
});
afterEach(async () => {
  agent.stop();
  await app.close();
  db.close();
});

describe('VM-2222 the runs of a node that is gone while the master itself holds it out of service', () => {
  it('control: a node that just goes away has its runs given up', async () => {
    agent.stop();
    await until(() => !app.nodes!.connected(node().id));
    anHourLater();
    expect(state()).toEqual({ node: 'unreachable', cordon: null, run: 'lost' });
  });

  it('a node that does not come back from its update has them given up too', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${node().id}/image-update`,
      headers: { authorization: `Bearer ${owner}` },
      payload: {},
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const job = () => db.repos.jobs.list({ kind: 'node.update' })[0]!;
    await until(() => agent.state === 'stopped' && !app.nodes!.connected(node().id), 8000, 'the swap');
    anHourLater();
    await until(() => job().status === 'failed', 8000, 'the update gave up');
    anHourLater();
    expect(state().run).toBe('lost');
  });

  it('and so has a node the updated master refuses', async () => {
    proto = PROTOCOL_VERSION - 2;
    // The master was restarted: the node connects again and is refused.
    (app.nodes as unknown as { connections: Map<string, { socket: { close(code: number): void } }> }).connections
      .get(node().id)!
      .socket.close(1001);
    await until(() => agent.state === 'incompatible', 5000, 'the refusal');
    anHourLater();
    expect(state().run).toBe('lost');
  });

  it('at the latest the owner can end such a run with Stop', async () => {
    proto = PROTOCOL_VERSION - 2;
    (app.nodes as unknown as { connections: Map<string, { socket: { close(code: number): void } }> }).connections
      .get(node().id)!
      .socket.close(1001);
    await until(() => agent.state === 'incompatible', 5000, 'the refusal');
    anHourLater();
    // 409 when the run was given up already.
    await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${row.id}/stop`,
      headers: { authorization: `Bearer ${owner}` },
      payload: {},
    });
    anHourLater();
    expect(['lost', 'stopped']).toContain(state().run);
  });
});
