import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { loadEnv } from './env.js';
import { HttpError } from './errors.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function make(now?: () => number): Promise<FastifyInstance> {
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), now });
  return app;
}

describe('master app', () => {
  it('answers /api/v1/health', async () => {
    let t = 1_000_000;
    const a = await make(() => t);
    t += 5_500;
    const res = await a.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', role: 'master', uptime_s: 5 });
  });

  it('answers /api/v1/version', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/version' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ version: '0.0.0', proto: 1 });
  });

  it('uses the error format for unknown routes', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'route GET /api/v1/nope not found' } });
  });

  it('maps HttpError, validation errors and hides internal errors', async () => {
    const a = await make();
    a.get('/t/http', async () => {
      throw HttpError.conflict('slug taken', { slug: 'x' });
    });
    a.post('/t/valid', { schema: { body: { type: 'object', required: ['name'] } } }, async () => ({}));
    a.get('/t/boom', async () => {
      throw new Error('db password=hunter2 leaked');
    });
    const http = await a.inject({ method: 'GET', url: '/t/http' });
    expect(http.statusCode).toBe(409);
    expect(http.json()).toEqual({ error: { code: 'conflict', message: 'slug taken', details: { slug: 'x' } } });

    const valid = await a.inject({ method: 'POST', url: '/t/valid', payload: {} });
    expect(valid.statusCode).toBe(400);
    expect(valid.json().error.code).toBe('validation_error');

    const bad = await a.inject({
      method: 'POST',
      url: '/t/valid',
      headers: { 'content-type': 'application/json' },
      payload: '{',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toHaveProperty('code');

    const boom = await a.inject({ method: 'GET', url: '/t/boom' });
    expect(boom.statusCode).toBe(500);
    expect(boom.json()).toEqual({ error: { code: 'internal_error', message: 'internal server error' } });
  });
});
