// Worker run summaries live on the run (VM-1925, part 1 of VM-1762): `vibem summary` of a dev run writes no memory;
// `GET /runs/:id` carries it, run lists leave it out.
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
let runToken: string;
let runId: string;
let projectId: string;

beforeAll(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectId = project.id;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runId = run.id;
  runToken = tokens.create({ scope: `run:${run.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterAll(async () => {
  await app.close();
  db.close();
});

async function call(method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${runToken}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

describe('worker run summaries on the run (VM-1925)', () => {
  it('vibem summary of a dev run is stored on the run, read by GET /runs/:id, not in memory or run lists', async () => {
    const wrote = await call('POST', `/runs/${runId}/summary`, { text: '## Paging\nDone; docs open.' });
    expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
    expect(db.repos.memory.list(projectId, { kind: 'run_summary' })).toEqual([]);
    const one = await call('GET', `/runs/${runId}`);
    expect(one.status).toBe(200);
    expect(one.body.summary).toBe('## Paging\nDone; docs open.');
    const list = await call('GET', `/runs?filter[project_id]=${projectId}`);
    expect(list.status).toBe(200);
    const items = list.body.items as Record<string, unknown>[];
    expect(items.find((r) => r.id === runId)).not.toHaveProperty('summary');
  });
});
