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
      prompt_builder: { test: { may_write_tests: false } },
    });
    expect(ok.status).toBe(200);
    expect(String(ok.body.text)).toContain('5. Do not change tests or product code');
    expect((ok.body.blocks as { text: string }[]).every((b) => typeof b.text === 'string')).toBe(true);
    const saved = await app.inject({
      method: 'GET',
      url: '/api/v1/projects/shop/harness?mode=test',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(saved.json().text).not.toContain('5. Do not change tests or product code');

    const bad = await post('/projects/shop/harness/preview', {
      mode: 'dev',
      prompt_builder: { dev: { verification: 'x' } },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('prompt_builder.dev.verification');

    const global = await post('/harness/preview', { mode: 'merge', prompt_builder: { merge: { ask_owner: 'never' } } });
    expect(global.status).toBe(200);
  });

  it('shows the generated permissions section of the mode’s role from the previewed layer, live (VM-922)', async () => {
    mdb.repos.config.put({ permissions: { dev: { memory: { read: 'deny' } } } } as never);
    const shop = mdb.repos.projects.resolve('shop')!;
    mdb.repos.projects.update(shop.id, {
      config_overrides: { permissions: { dev: { memory: { read: 'ask' } } } },
    } as never);
    type Perm = { role: string; text: string; tokens: number };
    const global = (await post('/harness/preview', { mode: 'dev', prompt_builder: null })).body.permissions as Perm;
    expect(global.role).toBe('dev');
    expect(global.text).toMatch(/^## Your permissions \(Dev runs\)/);
    expect(global.text).toContain('memory.read allow → deny (global)');
    // The global layer does not see the project's change.
    expect(global.text).not.toContain('memory.read allow → ask');
    expect(global.tokens).toBeGreaterThan(0);
    const projectRes = await post('/projects/shop/harness/preview', { mode: 'dev', prompt_builder: null });
    const project = projectRes.body.permissions as Perm;
    expect(project.text).toContain('memory.read allow → ask (project)');
    expect(project.text).toContain('- Must ask: memory (read)');
    // Not part of the harness text a run gets from the builder.
    const harness = await app.inject({
      method: 'GET',
      url: '/api/v1/projects/shop/harness?mode=dev',
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(harness.json().text).not.toContain('Your permissions');
    expect(harness.json().permissions.role).toBe('dev');
    // A test run among parallel test sessions has its own role.
    mdb.repos.projects.update(shop.id, { config_overrides: { workflow: { max_merge_test_runs: 2 } } } as never);
    const test = (await post('/projects/shop/harness/preview', { mode: 'test', prompt_builder: null })).body
      .permissions as Perm;
    expect(test.role).toBe('parallel_test');
  });
});
