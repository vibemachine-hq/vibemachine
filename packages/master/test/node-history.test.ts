// GET /nodes/:id/history (task VM-310): the node's resource history over the API, by id or name; it follows
// nodes.read (VM-1942): project controllers and runs read it, a denied nodes.read answers permission_denied.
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

type ErrorBody = { error?: { code: string; message: string; details?: Record<string, unknown> } };
const get = async (url: string, token = owner) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  return { status: res.statusCode, body: res.json() as NodeHistory & ErrorBody };
};
const patch = async (url: string, payload: object) => {
  const res = await app.inject({ method: 'PATCH', url, headers: { authorization: `Bearer ${owner}` }, payload });
  expect(res.statusCode, res.body).toBe(200);
};
const runToken = (projectId: string, mode: string): string => {
  const run = db.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return tokens.create({ scope: `run:${run.id}` }).secret;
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

  it('follows nodes.read: project controllers and dev runs read it; a denied nodes.read names the permission (VM-1942)', async () => {
    const node = db.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const nodes = (app as unknown as { nodes: NodeService }).nodes;
    nodes.history!.record(node.id, {
      at: new Date().toISOString(),
      cpu: 40,
      ram: { total_mb: 8000, free_mb: 5000 },
      agent_memory: { rss_mb: 210, used_mb: 180, peak_mb: null, limit_mb: null, heap_used_mb: 90, heap_live_mb: 70 },
    });
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
    const dev = runToken(project.id, 'dev');
    const test = runToken(project.id, 'test');
    for (const token of [controller, dev, test]) {
      const res = await get(`/api/v1/nodes/deck/history`, token);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.samples[0]).toMatchObject({
        cpu_pct: 40,
        memory_used_mb: 3000,
        agent_rss_mb: 210,
        agent_heap_used_mb: 90,
        agent_heap_live_mb: 70,
      });
    }

    // The project layer denies nodes.read to dev runs: 403 permission_denied naming the capability, not "owner only".
    await patch(`/api/v1/projects/${project.id}/config`, { permissions: { dev: { nodes: { read: 'deny' } } } });
    const denied = await get(`/api/v1/nodes/deck/history`, dev);
    expect(denied.status).toBe(403);
    expect(denied.body.error?.message).not.toMatch(/owner only/);
    expect(denied.body.error?.details).toMatchObject({ reason: 'permission_denied', capability: 'nodes.read' });
    expect((await get(`/api/v1/nodes/deck/history`, test)).status).toBe(200);

    // A route its role lacks by default names the capability too (the inventory stays nodes.inspect).
    const inventory = await get(`/api/v1/nodes/deck/inventory`, controller);
    expect(inventory.status).toBe(403);
    expect(inventory.body.error?.message).toMatch(/needs permission nodes\.inspect/);
    expect(inventory.body.error?.details).toMatchObject({ capability: 'nodes.inspect' });
  });
});
