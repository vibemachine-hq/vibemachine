// Secrets stay out of `idempotency_keys` (task VM-325): a POST whose answer carries a token stores only that its key
// was used — a replay answers 409 `idempotent_secret`, nothing is minted twice — and after a node join no table but
// the credential tables holds a raw token.
import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carriesSecret } from '../src/api/register.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';
import { SECRET_NOT_STORED } from '../src/db/repositories/idempotency.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';

/** The scan of the task: every TEXT column of every table. */
const TOKEN = /vbm_[A-Za-z0-9_-]{20,}/;

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;

beforeEach(async () => {
  mdb = createMasterDatabase({ path: ':memory:' });
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function post<T = Record<string, unknown>>(url: string, payload: object, key?: string, bearer = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(key !== undefined ? { 'idempotency-key': key } : {}),
    },
    payload,
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; message: string } } };
}

/** `table.column` holding a raw token, every TEXT column of every table. */
function tokensAtRest(): string[] {
  const out: string[] = [];
  const tables = mdb.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const cols = mdb.sqlite.pragma(`table_info("${name}")`) as { name: string }[];
    for (const col of cols) {
      const rows = mdb.sqlite
        .prepare(`SELECT "${col.name}" AS v FROM "${name}" WHERE typeof("${col.name}") = 'text'`)
        .all() as { v: string }[];
      if (rows.some((r) => TOKEN.test(r.v))) out.push(`${name}.${col.name}`);
    }
  }
  return out;
}
const stored = () => mdb.sqlite.prepare('SELECT key, status, response FROM idempotency_keys ORDER BY key').all();

describe('secrets in idempotent responses (VM-325)', () => {
  it('a token create stores no secret; a replay is 409 idempotent_secret and mints nothing', async () => {
    const before = mdb.repos.apiTokens.list().length;
    const first = await post<{ secret: string }>('/tokens', { scope: 'owner', name: 'ci' }, 'tok-1');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.secret).toMatch(TOKEN);
    const again = await post('/tokens', { scope: 'owner', name: 'ci' }, 'tok-1');
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('idempotent_secret');
    expect(again.body.error?.message).toMatch(/create a new one/);
    expect(mdb.repos.apiTokens.list()).toHaveLength(before + 1);
    // The key stays bound to its request.
    expect((await post('/tokens', { scope: 'owner', name: 'other' }, 'tok-1')).status).toBe(422);
    expect(stored()).toEqual([{ key: 'tok-1', status: 201, response: JSON.stringify(SECRET_NOT_STORED) }]);
    expect(JSON.stringify(stored())).not.toContain(first.body.secret);
  });

  it('after a join token, a join and other secret answers no table but the credential tables holds a token', async () => {
    const join = await post<{ secret: string }>('/nodes/tokens', { name: 'deck' }, 'join-1');
    expect(join.status, JSON.stringify(join.body)).toBe(201);
    const joined = await post(
      '/nodes/join',
      { token: join.body.secret, name: 'deck', hello: { proto: 7, vibem_version: '0.4.0', arch: 'arm64' } },
      'node-join',
      '',
    );
    expect(joined.status, JSON.stringify(joined.body)).toBe(201);
    expect(JSON.stringify(joined.body)).toMatch(TOKEN);
    expect(tokensAtRest().filter((c) => !c.startsWith('api_tokens.'))).toEqual([]);
    expect(stored()).toContainEqual({ key: 'join-1', status: 201, response: JSON.stringify(SECRET_NOT_STORED) });
  });

  it('answers without a secret replay as before: a token sent to the owner inbox, an ordinary create', () => {
    expect(carriesSecret(routes.createNodeJoinToken, { sent_to: 'owner_inbox', inbox_item_id: 'x' })).toBe(false);
    expect(carriesSecret(routes.createNodeJoinToken, { secret: 'vbm_x' })).toBe(true);
    expect(carriesSecret(routes.createTask, { title: 'plain' })).toBe(false);
    expect(carriesSecret(routes.createTask, { title: `pasted vbm_${'a'.repeat(24)}` })).toBe(true);
  });

  it('rows written before the fix are removed at start', async () => {
    mdb.repos.idempotency.put('owner', 'old', {
      fingerprint: 'f',
      status: 201,
      response: { secret: `vbm_${'b'.repeat(30)}` },
    });
    mdb.repos.idempotency.put('owner', 'plain', { fingerprint: 'f', status: 201, response: { id: 'x' } });
    await app.close();
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
    });
    await app.ready();
    expect(stored()).toEqual([{ key: 'plain', status: 201, response: '{"id":"x"}' }]);
    expect(mdb.repos.idempotency.purgeSecrets()).toBe(0);
  });
});
