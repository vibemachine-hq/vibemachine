// VM-2222 (core bug hunt 2026-12-22): nodes follow the master by default (`maintenance.auto_update: follow_master`), but
// the automatic update looks only at `ready`, connected nodes. A master update that raises the node protocol by two or
// more refuses every other node (cordoned `protocol_mismatch`), so exactly these nodes are never updated by themselves,
// although the `node.update` job can update a refused node (the offer on its next hello, VM-448). Expected (VM-1593,
// SPEC "Following the master"): "as soon as the target differs, the master queues `node.update`". Real master (hello,
// refusal, node row), real node agent and real updater; only the job queue is a recorder.
import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { defaultWebSocketFactory } from '../../../../packages/node/src/agent.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import { PROTOCOL_VERSION } from '../../../../packages/shared/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { NodeAutoUpdater } from '../../../../packages/master/src/nodes/auto-updater.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { until, world, type World } from './node-harness.js';

const NEW = {
  version: '9.9.9',
  commit: 'b'.repeat(40),
  dirty: false,
  release: true,
  image: `ghcr.io/vibemachine-hq/vibemachine:v9.9.9@sha256:${'b'.repeat(64)}`,
};

let w: World;
let app: FastifyInstance;
let db: MasterDatabase;
let url: string;
let agent: NodeAgent | undefined;
beforeEach(async () => {
  w = await world();
  db = memoryDb();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens: new TokenService({ repos: db.repos }),
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;
});
afterEach(async () => {
  agent?.stop();
  agent = undefined;
  await app.close();
  db.close();
  await w.close();
});

/** A node that speaks `proto` meets the updated master; then the updater's next tick. */
async function afterMasterUpdate(proto: number) {
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  const { token } = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: url,
    token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1 }),
    runs: { activeRuns: () => [] } as never,
    spool: new TranscriptSpool(join(w.tmp, 'spool')),
    connect: (to, headers) => {
      const ws = defaultWebSocketFactory(to, headers);
      const send = ws.send.bind(ws);
      ws.send = (data: string) => send(data.replace(/"proto":\d+/, `"proto":${proto}`));
      return ws;
    },
  });
  agent.start();
  await until(() => agent!.state === 'connected' || agent!.state === 'incompatible', 5000, 'the master answered');
  const queued: string[] = [];
  const updater = new NodeAutoUpdater({
    repos: db.repos,
    nodes: app.nodes!,
    build: () => NEW,
    updateJobs: { latestJob: () => null, enqueueAuto: (id) => (queued.push(id), { id: 'J1' } as never) },
  });
  await updater.tick('UTC');
  const node = db.repos.nodes.list()[0]!;
  return { agent: agent.state, cordon: node.cordon_reason ?? null, updatesQueued: queued.length };
}

describe('VM-2222 the automatic update of a node after the master was updated', () => {
  it('control: a node one protocol behind gets its update', async () => {
    expect(await afterMasterUpdate(PROTOCOL_VERSION - 1)).toEqual({ agent: 'connected', cordon: null, updatesQueued: 1 });
  });

  it('a node two protocols behind, refused by the master, gets its update too', async () => {
    expect(await afterMasterUpdate(PROTOCOL_VERSION - 2)).toEqual({
      agent: 'incompatible',
      cordon: 'protocol_mismatch',
      updatesQueued: 1,
    });
  });
});
