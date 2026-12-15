import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeClock, memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { apiTokens } from '../db/schema.js';
import { bearerSecret } from './routes.js';
import { hashSecret } from './service.js';
import { TokenService } from './tokens.js';

let mdb: MasterDatabase;
let clock: { t: number };
let tokens: TokenService;

beforeEach(() => {
  mdb = memoryDb();
  clock = { t: Date.parse('2026-11-24T12:00:00.000Z') };
  tokens = new TokenService({ repos: mdb.repos, now: () => clock.t });
});
afterEach(() => mdb.close());

const project = () => mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
const run = (project_id: string) =>
  mdb.repos.runs.create({ project_id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low', status: 'running' });

describe('TokenService', () => {
  it('stores only the SHA-256 of the secret and returns the secret once', () => {
    const { token, secret } = tokens.create({ name: 'ci', scope: 'owner' });
    expect(secret).toMatch(/^vbm_[A-Za-z0-9_-]{43}$/);
    const row = mdb.db.select().from(apiTokens).all();
    expect(row).toHaveLength(1);
    expect(row[0]!.hash).toBe(hashSecret(secret));
    expect(JSON.stringify(row)).not.toContain(secret.slice(4));
    expect(token).not.toHaveProperty('hash');
    expect(tokens.list()[0]).toEqual(token);
    expect(tokens.resolve(secret)?.grant).toEqual({ kind: 'owner' });
  });

  it('canonicalises controller:<slug> to the project ULID', () => {
    const p = project();
    const { token, secret } = tokens.create({ scope: 'controller:alpha' });
    expect(token.scope).toBe(`controller:${p.id}`);
    expect(tokens.resolve(secret)?.grant).toEqual({ kind: 'controller', project: p.id });
    expect(tokens.create({ scope: 'controller:global' }).token.scope).toBe('controller:global');
  });

  it('rejects unknown subjects, bad scopes and past expiry', () => {
    expect(() => tokens.create({ scope: 'controller:nope' })).toThrow(/project not found/);
    expect(() => tokens.create({ scope: 'run:01J0000000000000000000000' })).toThrow(/run not found/);
    expect(() => tokens.create({ scope: 'node:01J0000000000000000000000' })).toThrow(/node not found/);
    expect(() => tokens.create({ scope: 'root' })).toThrow(/invalid token request/);
    expect(() => tokens.create({ scope: 'owner', expires_at: '2026-11-24T11:00:00.000Z' })).toThrow(/past/);
  });

  it('expires tokens at expires_at', () => {
    const { secret } = tokens.create({ scope: 'owner', expires_at: '2026-11-24T13:00:00.000Z' });
    expect(tokens.resolve(secret)).toBeDefined();
    clock.t = Date.parse('2026-11-24T13:00:00.000Z');
    expect(tokens.resolve(secret)).toBeUndefined();
  });

  it('run tokens carry the run project and die when the run ends', () => {
    const p = project();
    const r = run(p.id);
    const { secret } = tokens.create({ scope: `run:${r.id}` });
    expect(tokens.resolve(secret)?.grant).toEqual({ kind: 'run', run: r.id, project: p.id });
    mdb.repos.runs.update(r.id, { status: 'succeeded' });
    expect(tokens.resolve(secret)).toBeUndefined();
    expect(() => tokens.create({ scope: `run:${r.id}` })).toThrow(/already ended/);
    expect(tokens.revokeRunTokens(r.id)).toBe(1);
    expect(tokens.list()).toEqual([]);
  });

  it('controller tokens die with their project, unknown secrets resolve to nothing', () => {
    const p = project();
    const { secret } = tokens.create({ scope: 'controller:alpha' });
    mdb.repos.projects.delete(p.id);
    expect(tokens.resolve(secret)).toBeUndefined();
    expect(tokens.resolve('vbm_unknown')).toBeUndefined();
    expect(tokens.resolve('no-prefix')).toBeUndefined();
    expect(tokens.resolve(undefined)).toBeUndefined();
  });

  it('a controller session token dies with its session, ended or idle, even unrevoked (VM-2008)', () => {
    const p = project();
    const r = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const { secret } = tokens.create({ scope: `controller:${p.id}`, name: `run ${r.id}` });
    // An owner's controller token that only looks like one (no such run) is not affected.
    const other = tokens.create({ scope: `controller:${p.id}`, name: 'run nightly-script' }).secret;
    expect(tokens.resolve(secret)?.grant).toEqual({ kind: 'controller', project: p.id });
    mdb.repos.runs.update(r.id, { status: 'idle' });
    expect(tokens.resolve(secret)).toBeUndefined();
    mdb.repos.runs.update(r.id, { status: 'running' });
    expect(tokens.resolve(secret)?.grant).toEqual({ kind: 'controller', project: p.id });
    mdb.repos.runs.update(r.id, { status: 'stopped' });
    expect(tokens.resolve(secret)).toBeUndefined();
    expect(tokens.resolve(other)?.grant).toEqual({ kind: 'controller', project: p.id });
  });

  it('touches last_used_at at most once per interval', () => {
    const { token, secret } = tokens.create({ scope: 'owner' });
    expect(token.last_used_at).toBeNull();
    tokens.resolve(secret);
    const first = mdb.repos.apiTokens.get(token.id)!.last_used_at;
    expect(first).not.toBeNull();
    tokens.resolve(secret);
    expect(mdb.repos.apiTokens.get(token.id)!.last_used_at).toBe(first);
  });

  it('parses bearer headers', () => {
    expect(bearerSecret('Bearer vbm_abc')).toBe('vbm_abc');
    expect(bearerSecret('bearer  vbm_abc ')).toBe('vbm_abc');
    expect(bearerSecret('Basic xyz')).toBeUndefined();
    expect(bearerSecret(undefined)).toBeUndefined();
  });
});

describe('/tokens API and bearer auth', () => {
  let app: FastifyInstance;
  const LAN = '10.0.1.5';

  beforeEach(async () => {
    const env = loadEnv({ VIBEM_ROLE: 'master', VIBEM_TRUSTED_CIDRS: LAN });
    app = await buildApp({ env, logger: pino({ level: 'silent' }), db: mdb, now: fakeClock() });
  });
  afterEach(() => app.close());

  const call = (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    opts: { bearer?: string; ip?: string; payload?: object } = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      remoteAddress: opts.ip ?? '203.0.113.9',
      headers: opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {},
      ...(opts.payload ? { payload: opts.payload } : {}),
    });

  it('owner creates, lists and revokes tokens; the secret appears only in the create response', async () => {
    const created = await call('POST', '/tokens', { ip: '10.0.1.5', payload: { name: 'cli', scope: 'owner' } });
    expect(created.statusCode).toBe(201);
    const { token, secret } = created.json<{ token: { id: string }; secret: string }>();
    const list = await call('GET', '/tokens', { bearer: secret });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(secret);
    expect(list.body).not.toContain('hash');
    expect(list.json().items).toHaveLength(1);
    expect((await call('DELETE', `/tokens/${token.id}`, { bearer: secret })).statusCode).toBe(200);
    const after = await call('GET', '/tokens', { bearer: secret });
    expect(after.statusCode).toBe(401);
    expect(after.json().error.message).toMatch(/invalid or expired/);
  });

  it('a token from a trusted network stays scoped, and an invalid token is not upgraded to owner', async () => {
    const { secret } = tokens.create({ scope: 'controller:global' });
    expect((await call('GET', '/tokens', { bearer: secret, ip: '10.0.1.5' })).statusCode).toBe(403);
    expect((await call('GET', '/tokens', { bearer: 'vbm_bogus', ip: '10.0.1.5' })).statusCode).toBe(401);
    expect((await call('GET', '/tokens', { ip: '10.0.1.5' })).statusCode).toBe(200);
  });

  it('/auth/me reports token callers', async () => {
    const { secret } = tokens.create({ scope: 'controller:global', expires_at: '2027-01-01T00:00:00.000Z' });
    const me = (await call('GET', '/auth/me', { bearer: secret })).json();
    expect(me).toMatchObject({
      authenticated: true,
      via: 'token',
      scope: 'controller:global',
      expires_at: '2027-01-01T00:00:00.000Z',
    });
  });

  it('validation errors on create do not echo input and return 400/404', async () => {
    const owner = tokens.create({ scope: 'owner' }).secret;
    const bad = await call('POST', '/tokens', { bearer: owner, payload: { scope: 'superuser' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('validation_failed');
    const missing = await call('POST', '/tokens', { bearer: owner, payload: { scope: 'controller:ghost' } });
    expect(missing.statusCode).toBe(404);
    const long = await call('POST', '/tokens', {
      bearer: owner,
      payload: { scope: 'owner', name: 'n'.repeat(100_000) },
    });
    expect(long.statusCode).toBe(400);
    expect(long.json().error.code).toBe('validation_failed');
    expect(long.body.length).toBeLessThan(2_000);
  });
});
