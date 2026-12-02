// GET /nodes/:id/history (task VM-310): the node's resource history over the API, by id or name, with owner scope.
import type { NodeHistory } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { NodeService } from '../src/nodes/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const get = async (url: string, token = owner) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  return { status: res.statusCode, body: res.json() as NodeHistory & { error?: { code: string } } };
};

describe('GET /nodes/:id/history', () => {
  it('returns the buckets of the node, by id or name; validates the query; owner and global controller', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const nodes = (app as unknown as { nodes: NodeService }).nodes;
    expect(nodes.history).toBeDefined();
    const now = Date.now();
    nodes.history!.record(node.id, {
      at: new Date(now - 120_000).toISOString(),
      cpu: 25,
      ram: { total_mb: 8000, free_mb: 6000 },
      disk: { total_mb: 1000, free_mb: 400 },
    });
    nodes.history!.record(node.id, { at: new Date(now).toISOString(), cpu: 75 });

    const byId = await get(`/api/v1/nodes/${node.id}/history`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ node_id: node.id, by: '1m', step_s: 60 });
    expect(byId.body.samples.map((s) => s.cpu_pct)).toEqual([25, 75]);
    expect(byId.body.samples[0]).toMatchObject({ memory_used_mb: 2000, disk_used_mb: 600, disk_total_mb: 1000 });

    const quarter = await get(`/api/v1/nodes/pi/history?by=15m&since=${new Date(now - 3600_000).toISOString()}`);
    expect(quarter.status).toBe(200);
    expect(quarter.body.by).toBe('15m');
    expect(quarter.body.samples.reduce((n, s) => n + s.heartbeats, 0)).toBe(2);

    expect((await get(`/api/v1/nodes/${node.id}/history?by=5m`)).status).toBe(400);
    expect((await get(`/api/v1/nodes/${node.id}/history?since=yesterday`)).status).toBe(400);
    expect((await get('/api/v1/nodes/nope/history')).status).toBe(404);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    expect((await get(`/api/v1/nodes/${node.id}/history`, global)).status).toBe(200);
  });
});
