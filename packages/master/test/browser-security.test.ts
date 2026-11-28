// Browser-facing auth hardening found by the testing session 2026-11-24 (4), fixed by tasks 121-123.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildApp } from '../src/app.js';
import type { PasswordHasher } from '../src/auth/password.js';
import { SESSION_COOKIE } from '../src/auth/routes.js';
import { AuthService, SESSION_TOUCH_INTERVAL_MS, SESSION_TTL_MS } from '../src/auth/service.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;
let clock = Date.parse('2026-11-24T10:00:00.000Z');

const SETUP_CODE = 'TEST-SETUP-CODE-0001';

async function make(trusted: string, extra: Record<string, string> = {}): Promise<FastifyInstance> {
  const env = loadEnv({ VIBEM_ROLE: 'master', VIBEM_TRUSTED_CIDRS: trusted, ...extra });
  const now = () => clock;
  const auth = new AuthService({
    repos: mdb.repos,
    hasher: fakeHasher,
    trustedCidrs: env.trustedCidrs,
    now,
    setupCode: SETUP_CODE,
  });
  app = await buildApp({ env, logger: pino({ level: 'silent' }), db: mdb, auth, now });
  return app;
}

beforeEach(() => {
  mdb = memoryDb();
  clock = Date.parse('2026-11-24T10:00:00.000Z');
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  mdb.close();
});

describe('cross-site access to a trusted-network master', () => {
  // Task 121: a page on any site the owner visits from the LAN can open ws://<master>/api/v1/events; the trusted
  // network makes it the owner, and WebSockets are not covered by CORS (cross-site WebSocket hijacking).
  it('rejects a WebSocket upgrade from a foreign Origin (task 121)', async () => {
    await make('127.0.0.1/32');
    const port = await listenOnTestPort((p) => app!.listen({ port: p, host: '127.0.0.1' }));
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
        headers: { origin: 'http://evil.example' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => {
        ws.terminate();
        resolve(101);
      });
      ws.on('error', () => resolve(-1));
    });
    expect(status).toBe(403);
  });

  it('still accepts a same-origin WebSocket upgrade (control)', async () => {
    await make('127.0.0.1/32');
    const port = await listenOnTestPort((p) => app!.listen({ port: p, host: '127.0.0.1' }));
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      ws.on('open', () => {
        ws.terminate();
        resolve(true);
      });
      ws.on('unexpected-response', () => resolve(false));
      ws.on('error', () => resolve(false));
    });
    expect(opened).toBe(true);
  });

  // Task 122: with DNS rebinding, an attacker domain resolves to the master's LAN address; the browser then treats
  // the master as same-origin with the attacker page, and the trusted network makes every request the owner
  // (e.g. POST /tokens {scope: owner} and read the secret). The Host header is not checked.
  it('does not grant owner access to a request for a foreign Host (task 122)', async () => {
    await make('10.0.1.42');
    const res = await app!.inject({
      method: 'GET',
      url: '/api/v1/tokens',
      remoteAddress: '10.0.1.42',
      headers: { host: 'rebind.evil.example:3100' },
    });
    expect(res.statusCode).not.toBe(200);
  });
});

describe('Host and Origin checks for cookie/trusted callers', () => {
  const lan = { remoteAddress: '10.0.1.42' } as const;

  it('grants trusted access for IP hosts, localhost and VIBEM_PUBLIC_HOSTS names', async () => {
    await make('10.0.1.42', { VIBEM_PUBLIC_HOSTS: 'myagent.local' });
    for (const host of ['10.0.1.5:3100', 'localhost:3100', 'myagent.local:3100']) {
      const res = await app!.inject({ method: 'GET', url: '/api/v1/auth/me', ...lan, headers: { host } });
      expect(res.json(), host).toMatchObject({ authenticated: true, via: 'trusted' });
    }
    const foreign = await app!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      ...lan,
      headers: { host: 'rebind.evil.example:3100' },
    });
    expect(foreign.json()).toMatchObject({ authenticated: false });
  });

  it('rejects state-changing requests from a foreign Origin, allows same-origin and bearer callers', async () => {
    await make('10.0.1.42');
    const headers = { host: '10.0.1.5:3100', 'content-type': 'application/json' };
    const create = (origin: string | undefined, extra: Record<string, string> = {}) =>
      app!.inject({
        method: 'POST',
        url: '/api/v1/tokens',
        ...lan,
        headers: { ...headers, ...(origin ? { origin } : {}), ...extra },
        payload: { scope: 'owner' },
      });
    const evil = await create('http://evil.example');
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error.code).toBe('forbidden');
    expect((await create('null')).statusCode).toBe(403);
    expect((await create('http://10.0.1.5:3100')).statusCode).toBe(201);
    const noOrigin = await create(undefined);
    expect(noOrigin.statusCode).toBe(201);
    const bearer = { authorization: `Bearer ${noOrigin.json().secret as string}` };
    expect((await create('http://evil.example', bearer)).statusCode).toBe(201);
  });

  it('answer links (ntfy buttons) work from a foreign Origin and stay anonymous (task 464)', async () => {
    await make('10.0.1.42');
    const res = await app!.inject({
      method: 'POST',
      url: '/api/v1/notifications/answer/garbage',
      ...lan,
      headers: { host: '10.0.1.5:3100', origin: 'https://ntfy.sh', 'content-type': 'text/plain' },
      payload: '',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: false, message: 'Invalid link.' });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const pre = await app!.inject({
      method: 'OPTIONS',
      url: '/api/v1/notifications/answer/garbage',
      ...lan,
      headers: { host: '10.0.1.5:3100', origin: 'https://ntfy.sh', 'access-control-request-method': 'POST' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');
    expect(pre.headers['access-control-allow-methods']).toBe('POST');
    // Other routes keep the check.
    const other = await app!.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      ...lan,
      headers: { host: '10.0.1.5:3100', origin: 'https://ntfy.sh', 'content-type': 'application/json' },
      payload: { scope: 'owner' },
    });
    expect(other.statusCode).toBe(403);
  });

  it('rejects logout from a foreign Origin (no body CSRF)', async () => {
    await make('');
    const res = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: 'https://evil.example' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts VIBEM_ALLOWED_ORIGINS (dev server) on a WebSocket upgrade', async () => {
    await make('127.0.0.1/32', { VIBEM_ALLOWED_ORIGINS: 'http://localhost:5173' });
    const port = await listenOnTestPort((p) => app!.listen({ port: p, host: '127.0.0.1' }));
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
        headers: { origin: 'http://localhost:5173' },
      });
      ws.on('open', () => {
        ws.terminate();
        resolve(true);
      });
      ws.on('unexpected-response', () => resolve(false));
      ws.on('error', () => resolve(false));
    });
    expect(opened).toBe(true);
  });
});

describe('session cookie lifetime', () => {
  // Task 123: the server slides `expires_at` (48 h, decision 40); the cookie's Max-Age must slide with it, or the
  // browser drops the cookie at the login-time expiry however active the owner is.
  it('re-issues the session cookie with a fresh Max-Age when the session slides (task 123)', async () => {
    await make('');
    const setup = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { password: 'Passw0rd!', setup_code: SETUP_CODE },
    });
    expect(setup.statusCode).toBe(201);
    const secret = setup.cookies.find((c) => c.name === SESSION_COOKIE)?.value as string;

    clock += 40 * 60 * 60_000 + SESSION_TOUCH_INTERVAL_MS; // 40 h later: still valid, slides
    const res = await app!.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { [SESSION_COOKIE]: secret } });
    expect(res.json()).toMatchObject({ authenticated: true });
    const refreshed = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(refreshed?.maxAge).toBe(Math.floor(SESSION_TTL_MS / 1000));
    expect(refreshed).toMatchObject({ value: secret, httpOnly: true, sameSite: 'Lax', path: '/' });

    // Within the touch interval nothing slides and no cookie is sent.
    const again = await app!.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { [SESSION_COOKIE]: secret } });
    expect(again.cookies.find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
  });
});
