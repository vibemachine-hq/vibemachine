// "Docker unavailable since …" (task VM-606): the master stamps when Docker went down on the stored heartbeat and
// carries it across later failing heartbeats; GET /nodes/:id shows that time, not the latest heartbeat's.
import type { Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let node: Node;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-02T12:00:08.000Z') });
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'deck', arch: 'amd64' });
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.useRealTimers();
});

/** A heartbeat as the node sends it, at `at` on the master's clock (the WS handler). */
const heartbeat = (at: string, docker_ok: boolean) => {
  vi.setSystemTime(Date.parse(at));
  (app.nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(node.id, {
    at,
    cpus: 4,
    docker_ok,
  });
};
const dockerProblem = async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/nodes/${node.id}`,
    headers: { authorization: `Bearer ${owner}` },
  });
  return (res.json() as Node).problems!.find((p) => p.code === 'docker_unavailable');
};

describe('docker_unavailable since (task VM-606)', () => {
  it('keeps the first failing heartbeat across later ones; a recovery resets it', async () => {
    heartbeat('2026-12-02T12:00:08.000Z', true);
    expect(await dockerProblem()).toBeUndefined();
    heartbeat('2026-12-02T12:00:38.000Z', false);
    expect((await dockerProblem())?.since).toBe('2026-12-02T12:00:38.000Z');
    heartbeat('2026-12-02T12:02:08.000Z', false);
    heartbeat('2026-12-02T12:20:08.000Z', false);
    expect((await dockerProblem())?.since).toBe('2026-12-02T12:00:38.000Z');
    expect(db.repos.nodes.get(node.id)!.last_heartbeat).toMatchObject({
      at: '2026-12-02T12:20:08.000Z',
      docker_down_since: '2026-12-02T12:00:38.000Z',
    });
    // Back up: no problem and no stamp; down again starts a new count.
    heartbeat('2026-12-02T12:20:38.000Z', true);
    expect(await dockerProblem()).toBeUndefined();
    expect(db.repos.nodes.get(node.id)!.last_heartbeat).not.toHaveProperty('docker_down_since');
    heartbeat('2026-12-02T12:21:08.000Z', false);
    heartbeat('2026-12-02T12:21:38.000Z', false);
    expect((await dockerProblem())?.since).toBe('2026-12-02T12:21:08.000Z');
  });

  it('ignores a docker_down_since the node sends itself', async () => {
    vi.setSystemTime(Date.parse('2026-12-02T12:05:00.000Z'));
    (app.nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(node.id, {
      at: '2026-12-02T12:05:00.000Z',
      docker_ok: false,
      docker_down_since: '2020-01-01T00:00:00.000Z',
    });
    expect((await dockerProblem())?.since).toBe('2026-12-02T12:05:00.000Z');
  });
});

describe('docker_last_ok_at (VM-2705)', () => {
  const send = (at: string, docker_ok: boolean, extra: object = {}) => {
    vi.setSystemTime(Date.parse(at));
    (app.nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(node.id, {
      at,
      docker_ok,
      runtimes: ['docker', 'host'],
      ...extra,
    });
  };

  it('a node that never had Docker and takes host runs has no problem; once Docker answered, losing it is one', async () => {
    // A stamp the node sends itself does not count.
    send('2026-12-02T12:00:08.000Z', false, { docker_last_ok_at: '2020-01-01T00:00:00.000Z' });
    send('2026-12-02T12:00:38.000Z', false);
    expect(await dockerProblem()).toBeUndefined();
    expect(db.repos.nodes.get(node.id)!.last_heartbeat).not.toHaveProperty('docker_last_ok_at');
    send('2026-12-02T12:01:08.000Z', true);
    send('2026-12-02T12:01:38.000Z', false);
    send('2026-12-02T12:02:08.000Z', false);
    expect(await dockerProblem()).toMatchObject({ severity: 'error', since: '2026-12-02T12:01:38.000Z' });
    expect(db.repos.nodes.get(node.id)!.last_heartbeat).toMatchObject({
      docker_last_ok_at: '2026-12-02T12:01:08.000Z',
    });
  });
});
