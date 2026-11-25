// Node resources (task 131): effective allocatable = totals − reserve, owner overrides via PATCH /nodes/:id,
// per-run ceiling ≤ allocatable, null resets to the default, If-Match.
import { effectiveNodeResources, type Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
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

const PI = { cpus: 4, ram: { total_mb: 8064, free_mb: 5000 }, disk: { total_mb: 467968, free_mb: 300000 } };

const patch = async (id: string, body: object, headers: Record<string, string> = {}, token = owner) => {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/v1/nodes/${id}`,
    headers: { authorization: `Bearer ${token}`, ...headers },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as Node & { error?: { message: string } } };
};

describe('effectiveNodeResources', () => {
  it('defaults: allocatable = totals − reserve (1 CPU, 2048 MB, 20 GB), per-run max = allocatable', () => {
    expect(effectiveNodeResources({}, PI)).toEqual({
      totals: { cpus: 4, memory_mb: 8064, disk_gb: 457, pids: null },
      reserve: { cpus: 1, memory_mb: 2048, disk_gb: 20 },
      allocatable: { cpus: 3, memory_mb: 6016, disk_gb: 437, pids: 8192 },
      limits_per_run_max: { cpus: 3, memory_mb: 6016, disk_gb: 437 },
    });
    // Without a heartbeat only owner values and the pid default are known.
    expect(effectiveNodeResources({ allocatable: { cpus: 2 } }, null).allocatable).toEqual({
      cpus: 2,
      memory_mb: null,
      disk_gb: null,
      pids: 8192,
    });
    expect(effectiveNodeResources({ reserve: { cpus: 3.8 } }, PI).allocatable.cpus).toBe(0.5);
  });
});

describe('PATCH /nodes/:id (task 131)', () => {
  it('sets resources, labels and taints; validates the per-run ceiling; null resets; If-Match', async () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    const r = await patch('pi', {
      labels: { gpu: 'none' },
      taints: ['slow=yes:prefer'],
      resources: { allocatable: { cpus: 3, memory_mb: 5120 }, limits_per_run_max: { cpus: 2, memory_mb: 3072 } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.labels).toEqual({ gpu: 'none' });
    expect(r.body.resources).toEqual({
      allocatable: { cpus: 3, memory_mb: 5120 },
      limits_per_run_max: { cpus: 2, memory_mb: 3072 },
    });
    expect(r.body.effective_resources.allocatable).toMatchObject({ cpus: 3, memory_mb: 5120, disk_gb: 437 });
    expect(r.body.effective_resources.limits_per_run_max).toEqual({ cpus: 2, memory_mb: 3072, disk_gb: 437 });

    const tooBig = await patch(node.id, { resources: { limits_per_run_max: { memory_mb: 6000 } } });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error!.message).toMatch(
      /limits_per_run_max.memory_mb \(6000\) exceeds allocatable.memory_mb \(5120\)/,
    );
    const unknown = await patch(node.id, { resources: { allocatable: { gpus: 1 } } });
    expect(unknown.status).toBe(400);

    const reset = await patch(node.id, {
      resources: { allocatable: { memory_mb: null }, limits_per_run_max: { cpus: null, memory_mb: null } },
    });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.resources).toEqual({ allocatable: { cpus: 3 } });
    expect(reset.body.effective_resources.allocatable.memory_mb).toBe(6016);

    const stale = await patch(node.id, { labels: {} }, { 'if-match': '"1"' });
    expect(stale.status).toBe(409);
    const fresh = await patch(node.id, { labels: {} }, { 'if-match': `"${reset.body.version}"` });
    expect(fresh.status).toBe(200);

    db.repos.nodes.create({ name: 'x86', arch: 'amd64' });
    expect((await patch('pi', { name: 'x86' })).status).toBe(409);
    expect((await patch('nope', { labels: {} })).status).toBe(404);
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    expect(
      (await patch('pi', { labels: {} }, {}, tokens.create({ scope: `controller:${project.id}` }).secret)).status,
    ).toBe(403);
    // Heartbeats do not bump the version an owner edits against.
    db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...PI });
    expect(db.repos.nodes.get(node.id)!.version).toBe(fresh.body.version);
  });
});
