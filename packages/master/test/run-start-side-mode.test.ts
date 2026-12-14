// VM-1905: research and design are task types of dev runs (VM-1727), not run modes. A run start or preview naming them
// as its mode answers 400 with what to do instead (like `vibem run start --mode research`, VM-1841); nothing starts.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeAll(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await app.close();
  db.close();
});

const post = async (url: string, payload: object) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    payload,
  });
  return {
    status: res.statusCode,
    body: res.json() as { error: { code: string; message: string; details: { path: string; message: string }[] } },
  };
};

describe('run start with a side mode (VM-1905)', () => {
  it.each(['research', 'design'])('mode %s: 400 with the hint, no run', async (mode) => {
    for (const url of ['/projects/shop/runs', '/projects/shop/runs/preview']) {
      const res = await post(url, { mode });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_failed');
      expect(res.body.error.details).toEqual([
        { path: 'body.mode', message: expect.stringContaining(`${mode} is a task type, not a run mode`) },
      ]);
      expect(res.body.error.details[0]!.message).toContain(`task_types.${mode}`);
    }
    expect(db.repos.runs.list({})).toEqual([]);
  });

  it('an unknown mode names the work modes', async () => {
    const res = await post('/projects/shop/runs', { mode: 'chat' });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: 'body.mode', message: 'mode must be one of dev, test, merge' }]);
  });
});
