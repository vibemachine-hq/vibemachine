import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';

describe('harness draft preview routes (task 143)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  beforeEach(async () => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });
  const post = async (url: string, payload: object) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };

  it('previews a project draft without saving; invalid drafts are 400 with the field', async () => {
    const ok = await post('/projects/shop/harness/preview', {
      mode: 'test',
      prompt_builder: { test: { may_write_tests: false }, extra: 'Draft rule.' },
    });
    expect(ok.status).toBe(200);
    expect(String(ok.body.text)).toContain('Draft rule.');
    expect((ok.body.blocks as { text: string }[]).every((b) => typeof b.text === 'string')).toBe(true);
    const saved = await app.inject({
      method: 'GET',
      url: '/api/v1/projects/shop/harness?mode=test',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(saved.json().text).not.toContain('Draft rule.');

    const bad = await post('/projects/shop/harness/preview', {
      mode: 'dev',
      prompt_builder: { dev: { full_gate: 'x' } },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('prompt_builder.dev.full_gate');

    const global = await post('/harness/preview', { mode: 'merge', prompt_builder: { merge: { ask_owner: 'never' } } });
    expect(global.status).toBe(200);
  });
});
