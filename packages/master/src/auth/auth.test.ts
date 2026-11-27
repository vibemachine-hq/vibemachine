import { pino } from 'pino';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { argon2idHasher, type PasswordHasher } from './password.js';
import { LoginRateLimiter } from './rate-limit.js';
import { SESSION_COOKIE } from './routes.js';
import { AuthService, SESSION_MAX_AGE_MS, SESSION_TTL_MS } from './service.js';

/** Fast fake: these tests exercise the flow; the argon2id test at the bottom covers the real hasher. */
const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};

const PASSWORD = 'correct horse battery';
const SETUP_CODE = 'TEST-SETUP-CODE-0001';
let mdb: MasterDatabase;
let app: FastifyInstance | undefined;
let clock: number;

async function make(limiter?: LoginRateLimiter): Promise<FastifyInstance> {
  const now = () => clock;
  const auth = new AuthService({
    repos: mdb.repos,
    transaction: mdb.transaction,
    hasher: fakeHasher,
    now,
    setupCode: SETUP_CODE,
    ...(limiter ? { limiter } : {}),
  });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    auth,
    now,
  });
  return app;
}

beforeEach(() => {
  clock = Date.parse('2026-11-24T10:00:00.000Z');
  mdb = memoryDb();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  mdb.close();
});

function sessionCookie(res: LightMyRequestResponse) {
  return res.cookies.find((c) => c.name === SESSION_COOKIE);
}

function post(url: string, payload?: object, cookie?: string, ip = '10.0.0.5') {
  return app!.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    remoteAddress: ip,
    ...(payload ? { payload } : {}),
    ...(cookie !== undefined ? { cookies: { [SESSION_COOKIE]: cookie } } : {}),
  });
}

function me(cookie?: string) {
  return app!.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    ...(cookie !== undefined ? { cookies: { [SESSION_COOKIE]: cookie } } : {}),
  });
}

describe('first-run setup', () => {
  it('reports setup_required until a password is set, then logs the owner in', async () => {
    await make();
    expect((await me()).json()).toEqual({
      setup_required: true,
      authenticated: false,
      via: null,
      scope: null,
      expires_at: null,
      client_ip: '127.0.0.1',
    });

    const res = await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ setup_required: false, authenticated: true, via: 'session', scope: 'owner' });
    const c = sessionCookie(res);
    expect(c).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    // Plain http (LAN without TLS) must keep working, so the cookie is only Secure over https.
    expect(c?.secure).toBeFalsy();

    const after = await me(c?.value);
    expect(after.json()).toMatchObject({ setup_required: false, authenticated: true, scope: 'owner' });
    expect(mdb.repos.owner.get()?.password_hash).toBe(`fake:${PASSWORD}`);
  });

  it('refuses a second setup (409) and does not change the password', async () => {
    await make();
    await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE });
    const res = await post('/auth/setup', { password: 'attacker password', setup_code: SETUP_CODE });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('conflict');
    expect(sessionCookie(res)).toBeUndefined();
    expect(mdb.repos.owner.get()?.password_hash).toBe(`fake:${PASSWORD}`);
  });

  it('only one of two concurrent setups wins', async () => {
    await make();
    const [a, b] = await Promise.all([
      post('/auth/setup', { password: 'password-a', setup_code: SETUP_CODE }),
      post('/auth/setup', { password: 'password-b', setup_code: SETUP_CODE }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
  });

  it('validates the password without echoing it', async () => {
    await make();
    const res = await post('/auth/setup', { password: 'shrt123', setup_code: SETUP_CODE });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_failed');
    expect(res.body).not.toContain('shrt123');
    expect((await post('/auth/setup', {})).statusCode).toBe(400);
    expect((await post('/auth/setup')).statusCode).toBe(400);
    expect(mdb.repos.owner.get()).toBeUndefined();
  });

  it('refuses setup without the right setup code (403) and leaves the master unclaimed (task 239)', async () => {
    await make();
    const missing = await post('/auth/setup', { password: 'attacker-pass-123' });
    expect(missing.statusCode).toBe(400);
    const wrong = await post('/auth/setup', { password: 'attacker-pass-123', setup_code: 'AAAA-BBBB-CCCC-DDDD' });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toMatchObject({ code: 'forbidden', details: { reason: 'setup_code' } });
    expect(wrong.body).not.toContain(SETUP_CODE);
    expect(sessionCookie(wrong)).toBeUndefined();
    expect(mdb.repos.owner.get()).toBeUndefined();
    expect((await me()).json().setup_required).toBe(true);
    // Retyped from the log: lower case, spaces instead of dashes.
    const ok = await post('/auth/setup', { password: PASSWORD, setup_code: ' test setup code 0001 ' });
    expect(ok.statusCode).toBe(201);
  });

  it('rate limits setup-code guesses per client (429)', async () => {
    await make(new LoginRateLimiter({ maxFailures: 2, now: () => clock }));
    const guess = () => post('/auth/setup', { password: PASSWORD, setup_code: 'WRONG-CODE-0000' });
    expect((await guess()).statusCode).toBe(403);
    expect((await guess()).statusCode).toBe(403);
    const limited = await guess();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    // Even the right code waits: the limit is per client, not per guess.
    expect((await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE })).statusCode).toBe(429);
    expect(
      (await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE }, undefined, '10.0.0.6')).statusCode,
    ).toBe(201);
  });

  it('generates a readable 80-bit code when none is configured', () => {
    const a = new AuthService({ repos: mdb.repos });
    const b = new AuthService({ repos: mdb.repos });
    expect(a.setupCodeGenerated).toBe(true);
    expect(a.setupCodeDisplay).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(a.setupCodeDisplay).not.toBe(b.setupCodeDisplay);
    expect(new AuthService({ repos: mdb.repos, setupCode: 'my-own-code-123' }).setupCodeGenerated).toBe(false);
  });

  it('login before setup answers 409 setup_required', async () => {
    await make();
    const res = await post('/auth/login', { password: PASSWORD });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toEqual({ reason: 'setup_required' });
  });
});

describe('login and logout', () => {
  beforeEach(async () => {
    await make();
    await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE });
  });

  it('logs in with the right password and sets a fresh session cookie', async () => {
    const res = await post('/auth/login', { password: PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ authenticated: true, via: 'session', scope: 'owner' });
    const c = sessionCookie(res);
    expect(c?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await me(c?.value)).json().authenticated).toBe(true);
  });

  it('rejects a wrong password with 401 and no cookie', async () => {
    const res = await post('/auth/login', { password: 'wrong password' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthorized');
    // The login screen says how many tries are left before the lock-out (task 387).
    expect(res.json().error.details.remaining_attempts).toBeGreaterThanOrEqual(0);
    const again = await post('/auth/login', { password: 'wrong password' });
    expect(again.json().error.details.remaining_attempts).toBe(res.json().error.details.remaining_attempts - 1);
    expect(sessionCookie(res)).toBeUndefined();
  });

  it('stores only the hash of the session secret', async () => {
    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }));
    const rows = mdb.sqlite.prepare('select hash from sessions').all() as { hash: string }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.hash).not.toBe(c?.value);
    }
  });

  it('logout ends the session and clears the cookie', async () => {
    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }))?.value;
    const res = await post('/auth/logout', undefined, c);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(sessionCookie(res)?.value).toBe('');
    expect((await me(c)).json().authenticated).toBe(false);
    // Logging out without a session is harmless.
    expect((await post('/auth/logout')).statusCode).toBe(200);
  });

  it('ignores unknown cookies', async () => {
    expect((await me('not-a-session')).json().authenticated).toBe(false);
    expect((await me('')).json().authenticated).toBe(false);
  });

  it('slides active sessions and expires idle ones', async () => {
    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }))?.value;
    const first = (await me(c)).json().expires_at as string;
    clock += SESSION_TTL_MS / 2;
    const slid = (await me(c)).json();
    expect(slid.authenticated).toBe(true);
    expect(Date.parse(slid.expires_at)).toBeGreaterThan(Date.parse(first));
    clock += SESSION_TTL_MS + 1;
    expect((await me(c)).json().authenticated).toBe(false);
  });

  it('keeps a session used within 48 h and ends it after 48 h idle (decision 40, task 225)', async () => {
    const H = 60 * 60_000;
    expect(SESSION_TTL_MS).toBe(48 * H);
    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }))?.value;
    clock += 47 * H;
    const kept = await me(c);
    expect(kept.json().authenticated).toBe(true);
    expect(Date.parse(kept.json().expires_at)).toBe(clock + 48 * H);
    expect(sessionCookie(kept)?.maxAge).toBe(48 * 3600);
    clock += 49 * H;
    expect((await me(c)).json().authenticated).toBe(false);
  });

  it('ends a session 30 days after login even with constant activity (task 225)', async () => {
    const H = 60 * 60_000;
    expect(SESSION_MAX_AGE_MS).toBe(30 * 24 * H);
    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }))?.value;
    // The cap counts from the stored created_at (the repository's clock).
    const { created_at } = mdb.sqlite
      .prepare('select created_at from sessions order by created_at desc limit 1')
      .get() as {
      created_at: string;
    };
    const login = Date.parse(created_at);
    let last;
    while (clock + 24 * H < login + SESSION_MAX_AGE_MS) {
      clock += 24 * H;
      last = await me(c);
      expect(last.json().authenticated).toBe(true);
    }
    // The last slide is capped at the absolute maximum, and so is the cookie's Max-Age.
    expect(Date.parse(last!.json().expires_at)).toBe(login + SESSION_MAX_AGE_MS);
    expect(sessionCookie(last!)?.maxAge).toBe((login + SESSION_MAX_AGE_MS - clock) / 1000);
    clock = login + SESSION_MAX_AGE_MS + 1;
    expect((await me(c)).json().authenticated).toBe(false);
  });
});

describe('password change and sessions (task 370)', () => {
  let a: string;
  let b: string;
  const req = (method: 'GET' | 'POST' | 'DELETE', url: string, cookie?: string, payload?: object, ip = '10.0.0.5') =>
    app!.inject({
      method,
      url: `/api/v1${url}`,
      remoteAddress: ip,
      ...(payload ? { payload } : {}),
      ...(cookie !== undefined ? { cookies: { [SESSION_COOKIE]: cookie } } : {}),
    });
  beforeEach(async () => {
    await make(new LoginRateLimiter({ maxFailures: 3, windowMs: 60_000, now: () => clock }));
    a = sessionCookie(await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE }))!.value;
    clock += 61_000;
    b = sessionCookie(
      await app!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: '10.0.0.7',
        headers: { 'user-agent': 'Firefox/140' },
        payload: { password: PASSWORD },
      }),
    )!.value;
  });

  it('lists the sessions with the current one marked; anonymous callers get 401', async () => {
    const res = await req('GET', '/auth/sessions', a);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as { current: boolean; ip: string; user_agent: string | null }[];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ current: false, ip: '10.0.0.7', user_agent: 'Firefox/140' });
    expect(items[1]).toMatchObject({ current: true, ip: '10.0.0.5' });
    expect(JSON.stringify(items)).not.toMatch(/hash/);
    expect((await req('GET', '/auth/sessions')).statusCode).toBe(401);
    expect(
      (await req('POST', '/auth/password', undefined, { current_password: PASSWORD, new_password: 'x'.repeat(9) }))
        .statusCode,
    ).toBe(401);
  });

  it('a wrong current password is 401 and rate limited; the right one changes it and signs out the others', async () => {
    const wrong = await req('POST', '/auth/password', a, {
      current_password: 'nope-nope',
      new_password: 'new password 1',
    });
    expect(wrong.statusCode).toBe(401);
    expect((await me(b)).json().authenticated).toBe(true);
    const same = await req('POST', '/auth/password', a, { current_password: PASSWORD, new_password: PASSWORD });
    expect(same.statusCode).toBe(400);
    const short = await req('POST', '/auth/password', a, { current_password: PASSWORD, new_password: 'short' });
    expect(short.statusCode).toBe(400);

    const ok = await req('POST', '/auth/password', a, { current_password: PASSWORD, new_password: 'new password 1' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, sessions_signed_out: 1 });
    expect((await me(a)).json().authenticated).toBe(true);
    expect((await me(b)).json().authenticated).toBe(false);
    expect((await post('/auth/login', { password: PASSWORD }, undefined, '10.0.0.8')).statusCode).toBe(401);
    expect((await post('/auth/login', { password: 'new password 1' }, undefined, '10.0.0.8')).statusCode).toBe(200);
    const events = mdb.repos.events.list();
    expect(events.find((e) => e.type === 'auth.password_changed')).toMatchObject({ actor: 'owner' });

    // Repeated wrong current passwords lock the client out like logins.
    for (let i = 0; i < 3; i++) {
      await req('POST', '/auth/password', a, { current_password: `bad-${i}-xxxx`, new_password: 'another one 2' });
    }
    const locked = await req('POST', '/auth/password', a, {
      current_password: 'new password 1',
      new_password: 'another one 2',
    });
    expect(locked.statusCode).toBe(429);
  });

  it('signs out one session or all others', async () => {
    const list = (await req('GET', '/auth/sessions', a)).json().items as { id: string; current: boolean }[];
    const other = list.find((x) => !x.current)!;
    expect((await req('DELETE', `/auth/sessions/${other.id}`, a)).statusCode).toBe(200);
    expect((await me(b)).json().authenticated).toBe(false);
    expect((await req('DELETE', `/auth/sessions/${other.id}`, a)).statusCode).toBe(404);

    const c = sessionCookie(await post('/auth/login', { password: PASSWORD }, undefined, '10.0.0.9'))!.value;
    const res = await req('POST', '/auth/sessions/sign-out-others', a);
    expect(res.json()).toEqual({ ok: true, signed_out: 1 });
    expect((await me(c)).json().authenticated).toBe(false);
    expect((await me(a)).json().authenticated).toBe(true);
    // Signing out the own session clears the cookie.
    const own = list.find((x) => x.current)!;
    const self = await req('DELETE', `/auth/sessions/${own.id}`, a);
    expect(sessionCookie(self)?.value).toBe('');
    expect((await me(a)).json().authenticated).toBe(false);
  });
});

describe('login rate limiting', () => {
  beforeEach(async () => {
    await make(new LoginRateLimiter({ maxFailures: 3, windowMs: 60_000, now: () => clock }));
    await post('/auth/setup', { password: PASSWORD, setup_code: SETUP_CODE });
  });

  it('blocks an IP after repeated failures, even with the right password, until the window passes', async () => {
    for (let i = 0; i < 3; i++) expect((await post('/auth/login', { password: `wrong-${i}-xx` })).statusCode).toBe(401);
    const blocked = await post('/auth/login', { password: PASSWORD });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('rate_limited');
    expect(blocked.headers['retry-after']).toBe('60');
    expect(sessionCookie(blocked)).toBeUndefined();

    // Another client is not affected.
    expect((await post('/auth/login', { password: PASSWORD }, undefined, '10.0.0.9')).statusCode).toBe(200);

    clock += 60_001;
    expect((await post('/auth/login', { password: PASSWORD })).statusCode).toBe(200);
  });

  it('a success resets the failure count', async () => {
    for (let i = 0; i < 2; i++) await post('/auth/login', { password: 'wrong password' });
    expect((await post('/auth/login', { password: PASSWORD })).statusCode).toBe(200);
    for (let i = 0; i < 2; i++) await post('/auth/login', { password: 'wrong password' });
    expect((await post('/auth/login', { password: PASSWORD })).statusCode).toBe(200);
  });

  it('parallel guesses cannot exceed the limit', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => post('/auth/login', { password: `guess-${i}-xxxx` })),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(3);
    expect(codes.filter((c) => c === 429)).toHaveLength(5);
  });
});

describe('LoginRateLimiter', () => {
  it('caps the number of tracked keys', () => {
    const limiter = new LoginRateLimiter({ maxFailures: 1, maxKeys: 2, now: () => 0 });
    limiter.fail('a');
    limiter.fail('b');
    limiter.fail('c');
    expect(limiter.check('a').allowed).toBe(true);
    expect(limiter.check('c').allowed).toBe(false);
  });
});

describe('argon2id hasher', () => {
  it('hashes with argon2id and verifies', async () => {
    const h = await argon2idHasher.hash(PASSWORD);
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await argon2idHasher.verify(h, PASSWORD)).toBe(true);
    expect(await argon2idHasher.verify(h, 'wrong password')).toBe(false);
    expect(await argon2idHasher.verify('garbage', PASSWORD)).toBe(false);
  });
});
