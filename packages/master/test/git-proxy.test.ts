// The read-only git proxy is served by the master app (tasks VM-236/VM-237): the routes exist outside /api/v1,
// refuse pushes and unknown tokens; the proxy itself is covered with real git in src/git/read-proxy.test.ts.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;

beforeEach(async () => {
  mdb = memoryDb();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

describe('git read proxy routes (VM-237)', () => {
  it('asks for credentials, refuses unknown tokens and every push', async () => {
    const refs = '/git-proxy/demo-code.git/info/refs?service=git-upload-pack';
    const none = await app.inject({ method: 'GET', url: refs });
    expect(none.statusCode).toBe(401);
    expect(none.headers['www-authenticate']).toContain('Basic');
    const basic = `Basic ${Buffer.from('vibem-run:vgr_unknown').toString('base64')}`;
    expect((await app.inject({ method: 'GET', url: refs, headers: { authorization: basic } })).statusCode).toBe(401);
    const push = await app.inject({
      method: 'GET',
      url: '/git-proxy/demo-code.git/info/refs?service=git-receive-pack',
    });
    expect(push.statusCode).toBe(403);
  });
});
