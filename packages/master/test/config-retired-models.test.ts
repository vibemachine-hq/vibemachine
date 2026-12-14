// Retired models (VM-1725): a config layer that names a model the provider retired is saved, with a notice naming
// the path and the replacement in the answer's warnings, on the global and the project layer.
import type { ConfigDocument } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeAll(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

async function patch(url: string, body: object) {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as ConfigDocument };
}

describe('retired models in a config (VM-1725)', () => {
  it('saves a project layer naming a retired model with a notice, and none once it names a current one', async () => {
    const old = await patch('/projects/shop/config', { models: { dev: { codex: { model: 'gpt-5.5' } } } });
    expect(old.status).toBe(200);
    expect(old.body.warnings).toEqual([
      'models.dev.codex.model: gpt-5.5 is retired (retired from Codex 2026-10-14) — use gpt-6.2-sol',
    ]);
    const current = await patch('/projects/shop/config', { models: { dev: { codex: { model: 'gpt-6.2-sol' } } } });
    expect(current.status).toBe(200);
    expect(current.body.warnings).toBeUndefined();
  });

  it('names a retired Claude model on the global layer', async () => {
    const res = await patch('/config', { models: { test: { claude: { model: 'claude-sonnet-4-5' } } } });
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([
      expect.stringMatching(/^models\.test\.claude\.model: .*use claude-sonnet-5-5$/),
    ]);
  });
});
