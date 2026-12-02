// GET /projects/:id/memory-stats (task VM-442) over HTTP: owner and the project's controller; another project's
// controller is refused; run stats groups carry peak memory.
import type { ProjectMemoryStats, RunStats } from '@vibem/shared';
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

const get = async <T>(url: string, token = owner) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
  return { status: res.statusCode, body: res.json() as T };
};

describe('GET /projects/:id/memory-stats (task VM-442)', () => {
  it('summarises measured runs and suggests a request and a limit', async () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    for (const peak of [1000, 1200, 1400, 1600, 2000]) {
      const r = db.repos.runs.create({
        project_id: shop.id,
        mode: 'dev',
        provider: 'claude',
        model: 'haiku',
        effort: 'low',
        status: 'succeeded',
      });
      db.repos.runs.update(r.id, {
        ended_at: new Date().toISOString(),
        resources_used: { peak_memory_mb: peak, limit_mb: 4096, oom: false },
      } as never);
    }
    const res = await get<ProjectMemoryStats>('/projects/shop/memory-stats');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      last: 50,
      modes: [{ mode: 'dev', runs: 5, p50_mb: 1400, p95_mb: 2000, max_mb: 2000 }],
      suggestion: { request_mb: 1792, limit_mb: 2560 },
    });
    expect((await get<ProjectMemoryStats>('/projects/shop/memory-stats?last=2')).body.suggestion).toBeNull();
    expect((await get('/projects/shop/memory-stats?last=0')).status).toBe(400);
    const own = tokens.create({ scope: `controller:${shop.id}` }).secret;
    expect((await get('/projects/shop/memory-stats', own)).status).toBe(200);
    const foreign = tokens.create({ scope: `controller:${other.id}` }).secret;
    expect((await get('/projects/shop/memory-stats', foreign)).status).toBe(403);
    expect((await get('/projects/nope/memory-stats')).status).toBe(404);
    const stats = await get<RunStats>('/runs/stats?group_by=mode');
    expect(stats.body.groups[0]!.peak_memory).toMatchObject({ runs: 5, p95_mb: 2000 });
  });
});
