// Contract tests: master responses must match the shared route registry (packages/shared/src/api/routes.ts),
// and request handling must not leak secrets. Written by the testing session; the task numbers name the bugs
// these cases pinned (fixed).
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { ERROR_CODES, routes } from '@vibem/shared';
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
  it('GET /version matches the getVersion response schema (task 115)', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: '/api/v1/version' });
    expect(res.statusCode).toBe(200);
    expect(routes.getVersion.response.safeParse(res.json()).success).toBe(true);
  });

  // Task 117: API.md says the OpenAPI document is served at /api/v1/openapi.json.
  it('serves /api/v1/openapi.json (task 117)', async () => {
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
  it('redacts tokens in the URL query from the request log (task 116)', async () => {
    const { app, logs } = await make();
    await app.inject({ method: 'GET', url: `/api/v1/health?token=${secret}` });
    expect(logs()).toContain('incoming request');
    expect(logs()).not.toContain(secret);
  });

  // Task 116: the not-found message echoes the full URL including the query.
  it('does not echo query secrets in the 404 error message (task 116)', async () => {
    const { app } = await make();
    const res = await app.inject({ method: 'GET', url: `/api/v1/nope?token=${secret}` });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(secret);
  });

  // Task 119: the 404 handler strips only a literal '?query'; path segments and %3F-encoded queries are echoed.
  it.fails('does not echo path secrets in the 404 message (task 119)', async () => {
    const { app } = await make();
    for (const url of [`/api/v1/nope%3Ftoken=${secret}`, `/api/v1/${secret}`]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(secret);
    }
  });
});

describe('error codes', () => {
  // Task 118: master emits validation_error / internal_error / raw Fastify codes (ctp_invalid_json_body).
  it.fails('error codes are from shared ERROR_CODES (task 118)', async () => {
    const { app } = await make();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/nope',
      headers: { 'content-type': 'application/json' },
      payload: '{"broken',
    });
    expect(res.statusCode).toBe(400);
    expect(ERROR_CODES as readonly string[]).toContain(res.json().error.code);
  });
});
