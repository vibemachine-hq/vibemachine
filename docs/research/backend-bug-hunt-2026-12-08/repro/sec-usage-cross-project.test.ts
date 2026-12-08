// Backend bug hunt (VM-1223), security: a project controller (`controller:<B>`) reads the usage, cost, task titles
// and wasted runs of every other project through GET /usage, /usage/breakdown and /usage/efficiency when it simply
// leaves out `?project=` — the handlers ignore the caller's project restriction (SPEC §12: "the route guard ... confines
// project/run tokens to their project (403 for other projects)"; API.md "C controller (project or global)").
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let ctlB: string;
let shopId: string;
const NOW = Date.parse('2026-11-25T12:00:00Z');
const IN = '2026-11-25T11:10:00.000Z';

beforeEach(async () => {
  db = memoryDb(Date.parse('2026-11-25T06:00:00Z'));
  const tokens = new TokenService({ repos: db.repos });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens, now: () => NOW });
  const r = db.repos;
  const shop = r.projects.create({ slug: 'shop', name: 'Shop' });
  const blog = r.projects.create({ slug: 'blog', name: 'Blog' });
  shopId = shop.id;
  ctlB = tokens.create({ scope: `controller:${blog.id}` }).secret;
  const task = r.tasks.create({ project_id: shop.id, title: 'Secret acquisition plan', type: 'feature', status: 'in_progress' } as never);
  const run = r.runs.create({ project_id: shop.id, mode: 'dev', provider: 'claude', model: 'sonnet', effort: 'low', status: 'failed', task_ids: [task.id] });
  r.usage.add({ at: IN, run_id: run.id, project_id: shop.id, provider: 'claude', model: 'sonnet', input: 100, output: 10, cache_read: 0, cache_write: 0, reasoning: 0, requests: 1, cost_usd: 7, unpriced: 0 });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const get = async (url: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${ctlB}` } });
  return { status: res.statusCode, text: res.body };
};

describe('project controller usage reads stay in its project', () => {
  it('GET /usage/breakdown?group_by=task shows no task of another project', async () => {
    const res = await get('/usage/breakdown?group_by=task&since=24h');
    // Either refused or confined: never another project's task title, id or cost.
    if (res.status === 200) {
      expect(res.text).not.toContain('Secret acquisition plan');
      expect(res.text).not.toContain(shopId);
    }
  });
  it('GET /usage/breakdown (group_by project) shows no other project', async () => {
    const res = await get('/usage/breakdown?since=24h');
    if (res.status === 200) expect(res.text).not.toContain(shopId);
  });
  it('GET /usage totals do not include another project\'s cost', async () => {
    const res = await get('/usage?since=24h');
    if (res.status === 200) expect(JSON.parse(res.text).totals.cost_usd).toBe(0);
  });
  it('GET /usage/efficiency lists no wasted run of another project', async () => {
    const res = await get('/usage/efficiency?since=24h');
    if (res.status === 200) expect(res.text).not.toContain(shopId);
  });
  it('GET /scheduler lists no other project', async () => {
    const res = await get('/scheduler');
    if (res.status === 200) expect(res.text).not.toContain(shopId);
  });
});
