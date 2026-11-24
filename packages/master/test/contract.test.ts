// Contract tests: master responses must match the shared route registry (packages/shared/src/api/routes.ts),
// and request handling must not leak secrets. Written by the testing session; `it.fails` cases pin open bugs —
// flip them to `it` when the referenced task is fixed.
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { routes } from '@vibem/shared';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/env.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function make(): Promise<{ app: FastifyInstance; logs: () => string }> {
  const chunks: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'info' }, sink) });
  return { app, logs: () => chunks.join('') };
}

describe('master ⇄ shared route registry contract', () => {
  it('GET /health matches the getHealth response schema', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(routes.getHealth.response.safeParse(res.json()).success).toBe(true);
  });

  // Task 115: master returns {version, proto, node}, VersionInfo expects {version, protocol, api}.
  it.fails('GET /version matches the getVersion response schema (task 115)', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: '/api/v1/version' });
    expect(res.statusCode).toBe(200);
    expect(routes.getVersion.response.safeParse(res.json()).success).toBe(true);
  });

  // Task 117: API.md says the OpenAPI document is served at /api/v1/openapi.json.
  it.fails('serves /api/v1/openapi.json (task 117)', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ openapi: '3.1.0' });
  });
});

describe('secret redaction on the request path', () => {
  const secret = 'sk-ant-testsecret0123456789abcdef';

  it('does not log the Authorization header value', async () => {
    const { app, logs } = await make();
    await app.inject({ method: 'GET', url: '/api/v1/health', headers: { authorization: `Bearer ${secret}` } });
    expect(logs()).not.toContain(secret);
  });

  // Task 116: req.url with a token in the query is logged verbatim.
  it.fails('redacts tokens in the URL query from the request log (task 116)', async () => {
    const { app, logs } = await make();
    await app.inject({ method: 'GET', url: `/api/v1/health?token=${secret}` });
    expect(logs()).toContain('incoming request');
    expect(logs()).not.toContain(secret);
  });

  // Task 116: the not-found message echoes the full URL including the query.
  it.fails('does not echo query secrets in the 404 error message (task 116)', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: `/api/v1/nope?token=${secret}` });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(secret);
  });
});
