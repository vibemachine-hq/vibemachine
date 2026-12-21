// POST /accounts {check: true} (VM-2189): the API key goes to the provider's model list (a fake fetch: tests never call
// providers) before anything is stored; a refused key is a 422 `key_refused` in the API error format, an accepted one
// a 201 account with `checked_at`; listing shows an unchecked account as such.
import type { Account } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { FetchLike } from '../integrations/ai-accounts.js';

const GOOD = 'sk-ant-api03-accepted-fake'; // secret-scan: allow (fake)

describe('POST /accounts with check (VM-2189)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  const calls: { url: string; key: string | undefined }[] = [];
  const providerFetch: FetchLike = (url, init) => {
    const key = init.headers['x-api-key'];
    calls.push({ url, key });
    return Promise.resolve({ ok: key === GOOD, status: key === GOOD ? 200 : 401 });
  };

  beforeAll(async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider('vibem'),
      providerFetch,
    });
  });
  afterAll(async () => {
    await app.close();
    mdb.close();
  });

  const post = async (payload: object) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/accounts',
      headers: { authorization: `Bearer ${owner}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as Account & { error: { code: string; message: string } } };
  };

  it('refuses a key the provider refuses, creates an accepted one checked', async () => {
    const base = { provider: 'claude', kind: 'api_key', check: true };
    const bad = await post({ ...base, name: 'typo', credential: 'sk-ant-typo' });
    expect(bad.status).toBe(422);
    expect(bad.body.error).toMatchObject({ code: 'key_refused', message: expect.stringContaining('HTTP 401') });
    expect(JSON.stringify(bad.body)).not.toContain('sk-ant-typo');
    expect(calls[0]).toEqual({ url: 'https://api.anthropic.com/v1/models?limit=1', key: 'sk-ant-typo' });

    const good = await post({ ...base, name: 'good', credential: GOOD });
    expect(good.status).toBe(201);
    expect(good.body.checked_at).toEqual(expect.any(String));

    const anyway = await post({ provider: 'claude', kind: 'api_key', name: 'typo', credential: 'sk-ant-typo' });
    expect(anyway.status).toBe(201);
    expect(anyway.body.checked_at).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
