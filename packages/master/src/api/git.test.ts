import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider, type LsRemote } from '../git/index.js';

describe('git provider info and remote test (task 324)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let controller: string;
  const calls: { url: string; username: string; password: string }[] = [];
  const lsRemote: LsRemote = (url, c) => {
    calls.push({ url, ...c });
    if (url.includes('private') && c.password !== 's3cret') {
      return Promise.reject(new Error(`git ls-remote ${url} failed: Authentication failed (tried ${c.password})`));
    }
    return Promise.resolve({ main: 'a'.repeat(40), develop: 'b'.repeat(40) });
  };

  beforeEach(async () => {
    mdb = memoryDb();
    calls.length = 0;
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    controller = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider('vibem'),
      lsRemote,
    });
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  const call = async (method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };

  it('reports the provider kind, reachability and capability flags', async () => {
    const res = await call('GET', '/git/provider', undefined, controller);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'fake',
      ok: true,
      capabilities: { repos: true, scoped_tokens: true, push_events: false },
      poll_minutes: 5,
    });
  });

  it('tests an http(s) remote anonymously or with a vault credential; failures carry no secret', async () => {
    const open = await call('POST', '/git/test', { remote: 'https://example.com/o/open.git' });
    expect(open.body).toEqual({ ok: true, branches: ['develop', 'main'], heads: 2, error: null });
    expect(calls[0]).toMatchObject({ username: '', password: '' });

    expect((await call('POST', '/secrets', { name: 'GH_BOT', value: 'bot:s3cret' })).status).toBe(201);
    const priv = await call('POST', '/git/test', { remote: 'https://example.com/o/private.git', credential: 'GH_BOT' });
    expect(priv.body).toMatchObject({ ok: true, heads: 2 });
    expect(calls[1]).toMatchObject({ username: 'bot', password: 's3cret' });

    expect((await call('POST', '/secrets', { name: 'WRONG', value: 'bot:nope-pass' })).status).toBe(201);
    const bad = await call('POST', '/git/test', { remote: 'https://example.com/o/private.git', credential: 'WRONG' });
    expect(bad.body).toMatchObject({ ok: false, heads: 0, branches: [] });
    expect(String(bad.body.error)).toContain('Authentication failed');
    expect(String(bad.body.error)).not.toContain('nope-pass');
  });

  it('refuses ssh remotes, unknown secrets, deploy keys and controllers', async () => {
    expect((await call('POST', '/git/test', { remote: 'git@github.com:o/r.git' })).status).toBe(400);
    expect((await call('POST', '/git/test', { remote: 'https://x.dev/r.git', credential: 'MISSING' })).status).toBe(
      404,
    );
    expect((await call('POST', '/secrets', { name: 'VIBEM_DEPLOY_KEY_X', value: 'k' })).status).toBe(409); // system name (task 345)
    const key = await call('POST', '/git/test', { remote: 'https://x.dev/r.git', credential: 'VIBEM_DEPLOY_KEY_X' });
    expect(key.status).toBe(400);
    expect((await call('POST', '/git/test', { remote: 'https://x.dev/r.git' }, controller)).status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
