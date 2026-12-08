// GET /system/history (task VM-723): the master's own memory history over the API; the server samples on ready.
import type { MasterHistory } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { bucketStart } from '../src/nodes/resource-history.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
  db?.close();
});

async function start(sampleMaster: boolean) {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    sampleMaster,
  });
  const get = async (url: string, token = owner) => {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    return { status: res.statusCode, body: res.json() as MasterHistory };
  };
  return { get };
}

describe('GET /system/history', () => {
  it('returns the buckets; validates the query; owner only', async () => {
    const { get } = await start(false);
    const now = Date.now();
    db.repos.masterSamples.add('1m', bucketStart(now - 120_000, '1m'), {
      rss_mb: 300,
      heap_used_mb: 100,
      with_node: false,
    });
    db.repos.masterSamples.add('1m', bucketStart(now, '1m'), { rss_mb: 500 });
    const res = await get('/api/v1/system/history');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ by: '1m', step_s: 60 });
    expect(res.body.samples.map((s) => s.rss_mb)).toEqual([300, 500]);
    // Event-loop delay and handles (VM-892): averaged per bucket, the highest p99 and handle count kept.
    db.repos.masterSamples.add('1m', bucketStart(now, '1m'), { loop_p50_ms: 4, loop_p99_ms: 30, handles: 40 });
    db.repos.masterSamples.add('1m', bucketStart(now, '1m'), { loop_p50_ms: 6, loop_p99_ms: 90, handles: 60 });
    const loop = (await get('/api/v1/system/history')).body.samples;
    expect(loop[0]).toMatchObject({ loop_p50_ms: null, loop_p99_ms: null, handles: null, handles_max: null });
    expect(loop[1]).toMatchObject({
      rss_mb: 500,
      loop_p50_ms: 5,
      loop_p99_ms: 60,
      loop_p99_max_ms: 90,
      handles: 50,
      handles_max: 60,
    });
    expect((await get('/api/v1/system/history?by=5m')).status).toBe(400);
    expect((await get('/api/v1/system/history?since=yesterday')).status).toBe(400);
    const anon = await app.inject({ method: 'GET', url: '/api/v1/system/history' });
    expect(anon.statusCode).toBe(401);
  });

  it('a master that samples itself (server.ts) has its own memory in history right after start', async () => {
    const { get } = await start(true);
    await app.ready();
    let samples: MasterHistory['samples'] = [];
    for (let i = 0; i < 50 && samples.length === 0; i++) {
      samples = (await get('/api/v1/system/history')).body.samples;
      if (samples.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    expect(samples).toHaveLength(1);
    expect(samples[0]!.rss_mb).toBeGreaterThan(0);
    expect(samples[0]!.heap_limit_mb).toBeGreaterThan(0);
    expect(samples[0]!.with_node).toBe(false);
    // The handle count is sampled from the first tick (VM-892); the delay once the probe measured a window.
    expect(samples[0]!.handles).toBeGreaterThan(0);
  });
});
