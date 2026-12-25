// GET /system/environment (VM-2847): who may read it, and that no secret value is in the answer.
import type { ServerEnvironment } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';

const SETUP_CODE = 'made-up-setup-code'; // secret-scan: allow (fake)
let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;

beforeAll(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  const env = loadEnv({
    VIBEM_ROLE: 'master',
    VIBEM_SETUP_CODE: SETUP_CODE,
    VIBEM_GITEA_URL: 'https://bot:made-up-pass@gitea.example.com/', // secret-scan: allow (fake)
  });
  app = await buildApp({ env, logger: createLogger({ level: 'silent', redactor: new Redactor() }), db, tokens });
});
afterAll(async () => {
  await app?.close();
  db?.close();
});

const read = (token?: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/system/environment',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

describe('GET /system/environment (VM-2847)', () => {
  it('answers the owner and the global controller, nobody else', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const status = async (scope: string) => (await read(tokens.create({ scope } as never).secret)).statusCode;
    expect(await status('owner')).toBe(200);
    expect(await status('controller:global')).toBe(200);
    expect(await status(`controller:${project.id}`)).toBe(403);
    expect(await status(`run:${run.id}`)).toBe(403);
    expect((await read()).statusCode).toBe(401);
  });

  it('tells that a secret is set, never its value', async () => {
    const res = await read(tokens.create({ scope: 'owner' }).secret);
    expect(res.body).not.toContain(SETUP_CODE);
    expect(res.body).not.toContain('made-up-pass');
    const item = (name: string) => (res.json() as ServerEnvironment).items.find((i) => i.name === name);
    expect(item('VIBEM_SETUP_CODE')).toMatchObject({ secret: true, state: 'set', value: null });
    expect(item('VIBEM_GITEA_URL')?.value).toBe('https://***@gitea.example.com/');
  });
});
