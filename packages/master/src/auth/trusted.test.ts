import { pino } from 'pino';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { normalizeIp, parseCidr, TrustedNetworks } from './network.js';
import type { PasswordHasher } from './password.js';
import { LoginRateLimiter } from './rate-limit.js';
import { SESSION_COOKIE } from './routes.js';
import { AuthService } from './service.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `fake:${p}`,
  verify: async (h, p) => h === `fake:${p}`,
};

const LAN = '10.0.1.42,10.0.1.7/32';
const VPN = 'fd00:8:1::5/128';
const PROXY = '172.20.0.2';

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;

const SETUP_CODE = 'TEST-SETUP-CODE-0001';

async function make(vars: Record<string, string> = {}): Promise<FastifyInstance> {
  const env = loadEnv({
    VIBEM_ROLE: 'master',
    VIBEM_TRUSTED_CIDRS: `${LAN},${VPN}`,
    VIBEM_TRUSTED_PROXIES: PROXY,
    ...vars,
  });
  const auth = new AuthService({
    repos: mdb.repos,
    hasher: fakeHasher,
    trustedCidrs: env.trustedCidrs,
    limiter: new LoginRateLimiter({ maxFailures: 2 }),
    setupCode: SETUP_CODE,
  });
  app = await buildApp({ env, logger: pino({ level: 'silent' }), db: mdb, auth });
  return app;
}

beforeEach(() => {
  mdb = memoryDb();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  mdb.close();
});

function me(remoteAddress: string, headers: Record<string, string> = {}, cookie?: string) {
  return app!.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    remoteAddress,
    headers,
    ...(cookie !== undefined ? { cookies: { [SESSION_COOKIE]: cookie } } : {}),
  });
}

describe('trusted addresses auto-login', () => {
  it('a listed client is the owner without a password', async () => {
    await make();
    const res = await me('10.0.1.42');
    expect(res.json()).toMatchObject({ authenticated: true, via: 'trusted', scope: 'owner', expires_at: null });
    expect(res.cookies).toHaveLength(0);
  });

  it('works for IPv6 addresses and IPv4-mapped addresses of dual-stack sockets', async () => {
    await make();
    expect((await me('fd00:8:1::5')).json().via).toBe('trusted');
    expect((await me('::ffff:10.0.1.7')).json().via).toBe('trusted');
  });

  it('a client outside the trusted networks must log in', async () => {
    await make();
    for (const ip of ['10.0.1.43', '192.168.2.10', '8.8.8.8', '2001:db8::1', '127.0.0.1']) {
      expect((await me(ip)).json(), ip).toMatchObject({ authenticated: false, via: null });
    }
  });

  it('nothing is trusted by default', async () => {
    await make({ VIBEM_TRUSTED_CIDRS: '' });
    expect((await me('10.0.1.42')).json().authenticated).toBe(false);
  });

  it('honours X-Forwarded-For from a trusted proxy', async () => {
    await make();
    expect((await me(PROXY, { 'x-forwarded-for': '10.0.1.42' })).json().via).toBe('trusted');
    expect((await me(PROXY, { 'x-forwarded-for': '8.8.8.8' })).json().authenticated).toBe(false);
  });

  it('rejects a spoofed X-Forwarded-For from an untrusted peer', async () => {
    await make();
    const res = await me('8.8.8.8', { 'x-forwarded-for': '10.0.1.42' });
    expect(res.json()).toMatchObject({ authenticated: false, via: null });
  });

  it('a trusted proxy cannot launder a spoofed hop: the first untrusted address counts', async () => {
    await make();
    // Client 8.8.8.8 sends a fake XFF; the proxy appends the real peer. The real peer is not trusted.
    const res = await me(PROXY, { 'x-forwarded-for': '10.0.1.42, 8.8.8.8' });
    expect(res.json().authenticated).toBe(false);
  });

  it('ignores X-Forwarded-For entirely when no proxy is configured', async () => {
    await make({ VIBEM_TRUSTED_PROXIES: '' });
    expect((await me(PROXY, { 'x-forwarded-for': '10.0.1.42' })).json().authenticated).toBe(false);
  });

  it('an explicit session still works and wins over the trusted check; logout falls back to trusted', async () => {
    await make();
    const setup = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { password: 'correct horse battery', setup_code: SETUP_CODE },
      remoteAddress: '10.0.1.42',
    });
    const cookie = setup.cookies.find((c) => c.name === SESSION_COOKIE)?.value;
    expect((await me('10.0.1.42', {}, cookie)).json().via).toBe('session');
    const out = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      remoteAddress: '10.0.1.42',
      cookies: { [SESSION_COOKIE]: cookie! },
    });
    expect((await me('10.0.1.42', {}, cookie)).json().via).toBe('trusted');
    expect(out.statusCode).toBe(200);
  });

  it('rate limits by the forwarded client address, not by the proxy', async () => {
    await make();
    await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { password: 'correct horse battery', setup_code: SETUP_CODE },
    });
    const login = (xff: string) =>
      app!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { password: 'wrong password' },
        remoteAddress: PROXY,
        headers: { 'x-forwarded-for': xff },
      });
    expect((await login('8.8.8.8')).statusCode).toBe(401);
    expect((await login('8.8.8.8')).statusCode).toBe(401);
    expect((await login('8.8.8.8')).statusCode).toBe(429);
    expect((await login('9.9.9.9')).statusCode).toBe(401);
  });

  it('marks the session cookie Secure when a trusted proxy terminates TLS', async () => {
    await make();
    const res = await app!.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { password: 'correct horse battery', setup_code: SETUP_CODE },
      remoteAddress: PROXY,
      headers: { 'x-forwarded-for': '8.8.4.4', 'x-forwarded-proto': 'https' },
    });
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE)?.secure).toBe(true);
  });
});

describe('TrustedNetworks', () => {
  it('parses CIDRs and single addresses', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8, family: 'ipv4' });
    expect(parseCidr('10.0.0.1')).toEqual({ address: '10.0.0.1', prefix: 32, family: 'ipv4' });
    expect(parseCidr('fd00::/8')).toEqual({ address: 'fd00::', prefix: 8, family: 'ipv6' });
    expect(parseCidr('10.0.0.0/8/1')).toMatch(/not an IP/);
    expect(parseCidr('::1/129')).toMatch(/prefix/);
    expect(parseCidr('10.0.0.0/-1')).toMatch(/prefix/);
  });

  it('matches addresses, single hosts and nothing when empty', () => {
    const n = new TrustedNetworks(['10.8.0.0/16', '10.0.1.5']);
    expect(n.contains('10.8.255.1')).toBe(true);
    expect(n.contains('10.9.0.1')).toBe(false);
    expect(n.contains('10.0.1.5')).toBe(true);
    expect(n.contains('10.0.1.6')).toBe(false);
    expect(n.contains('garbage')).toBe(false);
    expect(n.contains(undefined)).toBe(false);
    expect(new TrustedNetworks([]).contains('10.8.0.1')).toBe(false);
    expect(normalizeIp('::FFFF:10.0.0.1')).toBe('10.0.0.1');
  });
});
