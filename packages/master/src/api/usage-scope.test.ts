// VM-1283 (backend bug hunt VM-1223): a project token reads its own project's usage and scheduler state only.
// GET /usage, /usage/breakdown, /usage/efficiency and /scheduler used to ignore the caller's project when the
// request named none (SPEC §12: project/run tokens are confined to their project).
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctlBlog: string;
let runBlog: string;
let shopId: string;
let blogId: string;
const NOW = Date.parse('2026-11-25T12:00:00Z');
const IN = '2026-11-25T11:10:00.000Z';

beforeEach(async () => {
  db = memoryDb(Date.parse('2026-11-25T06:00:00Z'));
  const tokens = new TokenService({ repos: db.repos });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    now: () => NOW,
  });
  const r = db.repos;
  const shop = r.projects.create({ slug: 'shop', name: 'Shop' });
  const blog = r.projects.create({ slug: 'blog', name: 'Blog' });
  shopId = shop.id;
  blogId = blog.id;
  owner = tokens.create({ scope: 'owner' }).secret;
  ctlBlog = tokens.create({ scope: `controller:${blog.id}` }).secret;
  const spend = (projectId: string, title: string, cost: number, status: 'failed' | 'running') => {
    const task = r.tasks.create({ project_id: projectId, title, type: 'feature', status: 'in_progress' } as never);
    const run = r.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'sonnet',
      effort: 'low',
      status,
      task_ids: [task.id],
    });
    r.usage.add({
      at: IN,
      run_id: run.id,
      project_id: projectId,
      provider: 'claude',
      model: 'sonnet',
      input: 100,
      output: 10,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: cost,
      unpriced: 0,
    });
    return run;
  };
  spend(shop.id, 'Secret acquisition plan', 7, 'failed');
  const blogRun = spend(blog.id, 'Blog redesign', 2, 'running');
  runBlog = tokens.create({ scope: `run:${blogRun.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  db.close();
});

const get = async (url: string, token: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
  return { status: res.statusCode, text: res.body };
};

describe('project controller usage reads stay in its project (bug hunt repro)', () => {
  it('GET /usage/breakdown?group_by=task shows no task of another project', async () => {
    const res = await get('/usage/breakdown?group_by=task&since=24h', ctlBlog);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Secret acquisition plan');
    expect(res.text).not.toContain(shopId);
  });
  it('GET /usage/breakdown (group_by project) shows no other project', async () => {
    const res = await get('/usage/breakdown?since=24h', ctlBlog);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(shopId);
  });
  it("GET /usage totals do not include another project's cost", async () => {
    const res = await get('/usage?since=24h', ctlBlog);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).totals.cost_usd).toBe(2);
  });
  it('GET /usage/efficiency lists no wasted run of another project', async () => {
    const res = await get('/usage/efficiency?since=24h', ctlBlog);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(shopId);
  });
  it('GET /scheduler lists no other project', async () => {
    const res = await get('/scheduler', ctlBlog);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(shopId);
  });
});

describe('every usage/scheduler route answers a project token with its own project only', () => {
  const ROUTES = [
    '/usage?since=24h',
    '/usage?since=24h&group=account',
    '/usage/breakdown?since=24h',
    '/usage/breakdown?since=24h&group_by=project',
    '/usage/breakdown?since=24h&group_by=task',
    '/usage/breakdown?since=24h&group_by=run',
    '/usage/efficiency?since=24h',
    '/scheduler',
  ];

  it('the owner sees both projects (the data is there)', async () => {
    for (const url of ROUTES) {
      const res = await get(url, owner);
      expect(res.status, url).toBe(200);
      if (url.startsWith('/scheduler')) {
        const ids = (JSON.parse(res.text).projects as { project_id: string }[]).map((p) => p.project_id);
        // Without a running scheduler the list may be empty; when it lists projects it lists both.
        if (ids.length > 0) expect(ids, url).toEqual(expect.arrayContaining([shopId, blogId]));
      } else if (url.startsWith('/usage/')) {
        expect(res.text, url).toContain(shopId);
      }
    }
    expect(JSON.parse((await get('/usage?since=24h', owner)).text).totals.cost_usd).toBe(9);
  });

  for (const [who, token] of [
    ['controller:<blog>', () => ctlBlog],
    ['run token of blog', () => runBlog],
  ] as const) {
    it(`${who}: refused or confined to blog`, async () => {
      for (const url of ROUTES) {
        const res = await get(url, token());
        expect([200, 403], url).toContain(res.status);
        if (res.status !== 200) continue;
        expect(res.text, url).not.toContain(shopId);
        expect(res.text, url).not.toContain('Secret acquisition plan');
        if (url.startsWith('/scheduler')) {
          for (const p of JSON.parse(res.text).projects as { project_id: string }[])
            expect(p.project_id, url).toBe(blogId);
        }
      }
    });
    it(`${who}: naming another project is refused`, async () => {
      for (const url of ['/usage?project=shop', '/usage/breakdown?project=shop', '/usage/efficiency?project=shop']) {
        expect((await get(url, token())).status, url).toBe(403);
      }
    });
  }

  it('controller:<blog> sees its own spend', async () => {
    const res = await get('/usage/breakdown?since=24h&group_by=task', ctlBlog);
    expect(res.text).toContain('Blog redesign');
    expect(JSON.parse((await get('/usage?since=24h', ctlBlog)).text).totals.cost_usd).toBe(2);
  });
});
