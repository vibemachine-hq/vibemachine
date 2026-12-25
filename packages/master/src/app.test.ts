import { ConfigValidationError, PROTOCOL_VERSION, VERSION } from '@vibem/shared';
import { Agent as HttpAgent, get as httpGet } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { loadEnv } from './env.js';
import { HttpError } from './errors.js';
import { createLogger } from './logger.js';
import { Redactor } from './redact.js';
import { memoryDb } from '../test/db.js';
import { listenOnTestPort } from '../test/ports.js';

let app: FastifyInstance | undefined;
let stderrLines: string[] = [];
beforeEach(() => {
  stderrLines = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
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
    expect(res.json()).toEqual({ status: 'ok', role: 'master', uptime_s: 5, web_build: null });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('/api/v1/health names the build id of the served web UI (VM-343)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-webroot-'));
    try {
      writeFileSync(join(dir, 'index.html'), '<!doctype html>');
      writeFileSync(join(dir, 'build-id.json'), JSON.stringify({ id: 'abc1234-mx9' }));
      app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), webRoot: dir });
      expect((await app.inject({ method: 'GET', url: '/api/v1/health' })).json().web_build).toBe('abc1234-mx9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a broken percent sequence: pages get the app, anything else the API error format (VM-2566)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-webroot-'));
    const bad = '%E0%A4%A';
    try {
      writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
      app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), webRoot: dir });
      const a = app;
      const get = (url: string, headers = {}) => a.inject({ method: 'GET', url, headers });
      for (const url of [`/projects/shop/tasks/${bad}`, `/nodes/${bad}?tab=1`]) {
        const page = await get(url);
        expect(page.statusCode, url).toBe(200);
        expect(page.headers['content-type']).toMatch(/^text\/html/);
        expect(page.body).toContain('id="root"');
        // The hooks do not run for such an address: the headers are there all the same.
        expect(page.headers['x-frame-options']).toBe('DENY');
        expect(page.headers['content-security-policy']).toContain('frame-ancestors');
        expect(page.headers['x-request-id']).toBeTruthy();
      }
      const refused = [
        await get(`/api/v1/tasks/${bad}`),
        await get(`/assets/${bad}.js`),
        await get(`/nodes/${bad}`, { host: `${'0'.repeat(26)}-3000.preview.example.com` }),
        await a.inject({ method: 'POST', url: `/nodes/${bad}` }),
      ];
      for (const res of refused) {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: { code: 'bad_request', message: 'malformed address' } });
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a broken percent sequence without a web UI answers in the API error format (VM-2566)', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/nodes/%E0%A4%A' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('bad_request');
    expect(res.body).not.toContain('%E0');
  });

  it('answers /api/v1/version', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/version' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      version: VERSION,
      // A master from sources has no build stamp: never mistaken for a build (VM-533).
      build: `${VERSION}+unknown`,
      protocol: PROTOCOL_VERSION,
      api: 'v1',
      commit: null,
      image: null,
    });
    expect(res.json().uptime_s).toBeGreaterThanOrEqual(0);
  });

  it('sends browser security headers on every response, errors included (task 241)', async () => {
    const a = await make();
    for (const url of ['/api/v1/health', '/api/v1/nope', '/']) {
      const res = await a.inject({ method: 'GET', url });
      expect(res.headers, url).toMatchObject({
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'same-origin',
      });
    }
  });

  it('serves the OpenAPI document publicly', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json<{ openapi: string; paths: Record<string, unknown> }>();
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.paths).toHaveProperty('/version');
  });

  it('logs request URLs with query secrets redacted, also for 404 and 5xx', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'info' }, sink) });
    app.get('/t/boom', async () => {
      throw new Error('boom');
    });
    for (const url of ['/api/v1/health', '/api/v1/nope', '/t/boom']) {
      await app.inject({ method: 'GET', url: `${url}?topics=x&token=plain-opaque-value` });
    }
    const out = lines.join('');
    expect(out).toContain('incoming request');
    expect(out).toContain('token=[REDACTED]');
    expect(out).toContain('topics=x');
    expect(out).not.toContain('plain-opaque-value');
  });

  it('prints a generated setup code while setup is pending, never a configured one (task 239)', async () => {
    const capture = async (vars: Record<string, string>) => {
      const lines: string[] = [];
      const stderrStart = stderrLines.length;
      const destination = new Writable({
        write(chunk: Buffer, _enc, cb) {
          lines.push(chunk.toString());
          cb();
        },
      });
      const db = memoryDb();
      const a = await buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master', ...vars }),
        logger: createLogger({ level: 'info', redactor: new Redactor(), destination }),
        db,
      });
      await a.close();
      db.close();
      return { log: lines.join(''), stderr: stderrLines.slice(stderrStart).join('') };
    };
    const generated = await capture({});
    expect(generated.log).toMatch(/first-run setup pending: setup code [0-9A-Z]{4}(-[0-9A-Z]{4}){3} /);
    expect(generated.stderr).toMatch(/^Setup code: [0-9A-Z]{4}(-[0-9A-Z]{4}){3}\n$/);
    const configured = await capture({ VIBEM_SETUP_CODE: 'configured-code-4242' });
    expect(configured.log).toContain('VIBEM_SETUP_CODE');
    expect(configured.log).not.toContain('configured-code-4242');
    expect(configured.stderr).toBe('');
  });

  it('includes the install kind in first-run setup data', async () => {
    const db = memoryDb();
    const a = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_INSTALL_KIND: 'native' }),
      logger: pino({ level: 'silent' }),
      db,
    });
    const response = await a.inject({ method: 'GET', url: '/api/v1/auth/setup' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ install_kind: 'native' });
    await a.close();
    db.close();
  });

  it('uses the error format for unknown routes', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/api/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'no route for GET request' } });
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
    expect(valid.json().error.code).toBe('validation_failed');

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
    expect(boom.json()).toEqual({ error: { code: 'internal', message: 'internal server error' } });
  });

  it('answers an invalid stored config with 409 and logs errors with odd constructors at error level (task 429)', async () => {
    let logged = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logged += chunk.toString();
        cb();
      },
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'error', redactor: new Redactor(), destination }),
    });
    class Odd extends Error {
      constructor(n: number) {
        if (typeof n !== 'number') throw new TypeError('not a number');
        super(`odd ${n}`);
      }
    }
    app.get('/t/config', async () => {
      throw new ConfigValidationError('global', [{ path: 'modes.controller', message: 'unknown key' }]);
    });
    app.get('/t/odd', async () => {
      throw new Odd(7);
    });
    const config = await app.inject({ method: 'GET', url: '/t/config' });
    expect(config.statusCode).toBe(409);
    expect(config.json().error).toMatchObject({
      code: 'conflict',
      message: 'invalid config (global): modes.controller: unknown key',
      details: {
        reason: 'config_invalid',
        layer: 'global',
        errors: [{ path: 'modes.controller', message: 'unknown key' }],
      },
    });
    const odd = await app.inject({ method: 'GET', url: '/t/odd' });
    expect(odd.statusCode).toBe(500);
    expect(odd.json()).toEqual({ error: { code: 'internal', message: 'internal server error' } });
    expect(logged).toContain('odd 7');
  });
});

describe("what's new smoke check after an update (VM-1132)", () => {
  const build = (commit: string) => ({ version: VERSION, commit, dirty: false, built_at: null, image: null });

  async function start(smokeCheck: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-webroot-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><script type="module" src="/assets/i-1.js"></script>');
    writeFileSync(join(dir, 'assets', 'i-1.js'), 'export {}');
    writeFileSync(join(dir, 'build-id.json'), JSON.stringify({ id: 'web-42' }));
    const db = memoryDb();
    db.repos.config.put({ whats_new: { smoke_check: smokeCheck } });
    // The build the master ran before.
    db.repos.masterUpdates.create({
      from: null,
      to: { version: VERSION, commit: 'a1'.repeat(20), built_at: null },
      source: 'none',
      project: null,
      repo: null,
      merges: 0,
      tasks: [],
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      webRoot: dir,
      buildInfo: build('b2'.repeat(20)),
    });
    await app.ready();
    return { db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('on: loads the pages, scripts, health and version of this master and stores the result on the entry', async () => {
    const { db, cleanup } = await start(true);
    try {
      await vi.waitFor(() => expect(db.repos.masterUpdates.latest()?.smoke).not.toBeNull());
      const entry = db.repos.masterUpdates.latest()!;
      expect(entry.smoke).toMatchObject({ ok: true, web_build: 'web-42' });
      expect(entry.smoke?.checks.map((c) => c.name)).toContain('asset /assets/i-1.js');
      expect(db.repos.inbox.get(entry.inbox_id!)?.context).toContain('Smoke check passed');
    } finally {
      await app?.close();
      db.close();
      cleanup();
    }
  });

  it('off (the default): no check', async () => {
    const { db, cleanup } = await start(false);
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(db.repos.masterUpdates.latest()?.smoke).toBeNull();
    } finally {
      await app?.close();
      db.close();
      cleanup();
    }
  });
});

describe('graceful close (VM-331)', () => {
  it('ends a keep-alive connection whose response was still in flight when closing started', async () => {
    const a = await make();
    let release = () => {};
    let entered = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    a.get('/slow-close-test', async () => {
      entered();
      await held;
      return { ok: true };
    });
    await listenOnTestPort((port) => a.listen({ port, host: '127.0.0.1' }));
    const agent = new HttpAgent({ keepAlive: true });
    const response = new Promise<number>((resolve, reject) => {
      const req = httpGet(`${baseUrl(a)}/slow-close-test`, { agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
    });
    // The request is in flight when closing starts.
    await inHandler;
    const started = Date.now();
    const closed = a.close();
    app = undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect(await response).toBe(200);
    await closed;
    // Without reaping, the connection would stay for the keep-alive timeout (72 s).
    expect(Date.now() - started).toBeLessThan(3_000);
    agent.destroy();
  });
});

function baseUrl(a: FastifyInstance): string {
  const address = a.server.address();
  if (!address || typeof address !== 'object') throw new Error('not listening');
  return `http://127.0.0.1:${address.port}`;
}
