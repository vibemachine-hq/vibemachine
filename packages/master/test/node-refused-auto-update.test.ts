// VM-2320: a master update that raises the node protocol by two or more refuses every other node; the automatic update
// (`follow_master`) takes these nodes too. Real master (hello, refusal, node row), real node agent and real updater;
// only the job queue is a recorder.
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { defaultWebSocketFactory } from '../../node/src/agent.js';
import { TranscriptSpool } from '../../node/src/spool.js';
import { PROTOCOL_VERSION } from '@vibem/shared';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { NodeAutoUpdater } from '../src/nodes/auto-updater.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const NEW = {
  version: '9.9.9',
  commit: 'b'.repeat(40),
  dirty: false,
  release: true,
  image: `ghcr.io/vibemachine-hq/vibemachine:v9.9.9@sha256:${'b'.repeat(64)}`,
};

let tmp: string;
let app: FastifyInstance;
let db: MasterDatabase;
let url: string;
let agent: NodeAgent | undefined;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-refused-'));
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
  await rm(tmp, { recursive: true, force: true });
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
    spool: new TranscriptSpool(join(tmp, 'spool')),
    connect: (to, headers) => {
      const ws = defaultWebSocketFactory(to, headers);
      const send = ws.send.bind(ws);
      ws.send = (data: string) => send(data.replace(/"proto":\d+/, `"proto":${proto}`));
      return ws;
    },
  });
  agent.start();
  await vi.waitFor(() => expect(['connected', 'incompatible']).toContain(agent!.state), 5000);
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

describe('the automatic update of a node after the master was updated', () => {
  it('a node one protocol behind gets its update', async () => {
    expect(await afterMasterUpdate(PROTOCOL_VERSION - 1)).toEqual({
      agent: 'connected',
      cordon: null,
      updatesQueued: 1,
    });
  });

  it('a node two protocols behind, refused by the master, gets its update too', async () => {
    expect(await afterMasterUpdate(PROTOCOL_VERSION - 2)).toEqual({
      agent: 'incompatible',
      cordon: 'protocol_mismatch',
      updatesQueued: 1,
    });
  });
});
