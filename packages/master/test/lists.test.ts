// List conventions (task 173, SPEC §17.21): cursor pagination, uniform filters, ?fields= projection, per-caller
// default limits — contract tests per implemented list endpoint.
import { createClient, LIST_LIMITS, type Project, type Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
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

interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
interface ErrorBody {
  error: { code: string; details?: { path: string; message: string }[] };
}

async function get<T>(url: string, bearer = owner) {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${bearer}` } });
  return { status: res.statusCode, body: res.json() as T };
}
async function post<T>(url: string, payload: object, bearer = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    payload,
  });
  return res.json() as T;
}
const createTask = (body: object) => post<Task>('/projects/sync-music/tasks', body);

/** Follows next_cursor until the end; `between` runs after each page (to insert while paging). */
async function walk<T>(url: string, between?: (page: number) => Promise<void>): Promise<T[][]> {
  const pages: T[][] = [];
  let cursor: string | null = null;
  do {
    const sep = url.includes('?') ? '&' : '?';
    const res: { status: number; body: Page<T> } = await get<Page<T>>(
      cursor ? `${url}${sep}cursor=${encodeURIComponent(cursor)}` : url,
    );
    expect(res.status).toBe(200);
    pages.push(res.body.items);
    cursor = res.body.next_cursor;
    await between?.(pages.length);
  } while (cursor && pages.length < 100);
  return pages;
}

describe('tasks list', () => {
  it('pages with limit/cursor in key order; inserts while paging neither duplicate nor skip items', async () => {
    for (let i = 1; i <= 7; i++) await createTask({ title: `t${i}` });
    const pages = await walk<Task>('/projects/sync-music/tasks?limit=3', async (n) => {
      if (n === 1) await createTask({ title: 'inserted' });
    });
    const keys = pages.flat().map((t) => t.key);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 2]);
    expect(keys).toEqual(['SM-1', 'SM-2', 'SM-3', 'SM-4', 'SM-5', 'SM-6', 'SM-7', 'SM-8']);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('a deleted item at the cursor does not break the next page', async () => {
    for (let i = 1; i <= 4; i++) await createTask({ title: `t${i}` });
    const first = await get<Page<Task>>('/projects/sync-music/tasks?limit=2');
    await app.inject({ method: 'DELETE', url: '/api/v1/tasks/SM-2', headers: { authorization: `Bearer ${owner}` } });
    const next = await get<Page<Task>>(`/projects/sync-music/tasks?limit=2&cursor=${first.body.next_cursor}`);
    expect(next.body.items.map((t) => t.key)).toEqual(['SM-3', 'SM-4']);
    expect(next.body.next_cursor).toBeNull();
  });

  it('filters: eq, any-of, ne, array, boolean, number and time operators; shorthands still work', async () => {
    await createTask({ title: 'alpha', priority: 0, labels: ['ui'] });
    await createTask({ title: 'beta', priority: 2, labels: ['api', 'db'], owner_review: true });
    await createTask({ title: 'Gamma ray', priority: 3 });
    const keys = async (q: string) =>
      (await get<Page<Task>>(`/projects/sync-music/tasks?${q}`)).body.items.map((t) => t.key);
    expect(await keys('filter[priority]=2')).toEqual(['SM-2']);
    expect(await keys('filter[priority]=0,3')).toEqual(['SM-1', 'SM-3']);
    expect(await keys('filter[priority][ne]=0')).toEqual(['SM-2', 'SM-3']);
    expect(await keys('filter[labels]=db')).toEqual(['SM-2']);
    expect(await keys('filter[labels][ne]=ui')).toEqual(['SM-2', 'SM-3']);
    expect(await keys('filter[owner_review]=true')).toEqual(['SM-2']);
    expect(await keys('filter[attempts][gte]=0&filter[priority]=3')).toEqual(['SM-3']);
    expect(await keys('filter[title][contains]=RAY')).toEqual(['SM-3']);
    expect(await keys('filter[milestone_id]=null')).toEqual(['SM-1', 'SM-2', 'SM-3']);
    expect(await keys('filter[done_at][gte]=2000-01-01T00:00:00Z')).toEqual([]);
    expect(
      await keys(`filter[created_at][lte]=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`),
    ).toHaveLength(3);
    expect(await keys('label=ui')).toEqual(['SM-1']);
    expect(await keys('status=ready&filter[status]=ready&limit=1')).toEqual(['SM-1']);
  });

  it('rejects unknown filter fields, unsupported operators, bad values and unknown fields with 400', async () => {
    await createTask({ title: 'x' });
    for (const q of [
      'filter[nope]=1',
      'filter[status][contains]=re',
      'filter[status][gte]=a',
      'filter[priority][gt]=high',
      'filter[created_at][gte]=yesterday',
      'filter[owner_review]=maybe',
      'fields=id,nope',
      'fields=Bad-Name',
      'limit=0',
      `limit=${LIST_LIMITS.max + 1}`,
      'cursor=garbage',
    ]) {
      const res = await get<ErrorBody>(`/projects/sync-music/tasks?${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.error.code, q).toBe('validation_failed');
    }
  });

  it('an unknown ?fields= name answers with did-you-mean and the valid fields (VM-1768)', async () => {
    await createTask({ title: 'x' });
    const res = await get<{ error: { code: string; message: string; details: { message: string }[] } }>(
      '/projects/sync-music/tasks?fields=key,milestone,statuss',
    );
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(
      'unknown field in fields: milestone (did you mean milestone_id?), statuss (did you mean status?)',
    );
    const detail = res.body.error.details[0]!.message;
    expect(detail).toMatch(/; valid fields: .*\bkey\b.*\bmilestone_id\b.*\btitle\b/);
  });

  it('?fields= projects every item to the listed fields', async () => {
    await createTask({ title: 'compact' });
    const res = await get<Page<Record<string, unknown>>>('/projects/sync-music/tasks?fields=key,title,status');
    expect(res.body.items).toEqual([{ key: 'SM-1', title: 'compact', status: 'ready' }]);
    expect(res.body.next_cursor).toBeNull();
  });

  it('default page size is small for agent scopes and larger for the owner', async () => {
    for (let i = 0; i < LIST_LIMITS.agent + 2; i++) await createTask({ title: `t${i}` });
    const agent = await get<Page<Task>>('/projects/sync-music/tasks', ctl);
    expect(agent.body.items).toHaveLength(LIST_LIMITS.agent);
    expect(agent.body.next_cursor).not.toBeNull();
    const own = await get<Page<Task>>('/projects/sync-music/tasks');
    expect(own.body.items).toHaveLength(LIST_LIMITS.agent + 2);
    expect(own.body.next_cursor).toBeNull();
  });

  it('the typed client sends nested filters and skips schema validation for projections', async () => {
    for (const title of ['a', 'b', 'c']) await createTask({ title, priority: title === 'b' ? 1 : 2 });
    const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET',
        url: url.replace('http://master', ''),
        headers: { ...init?.headers },
      });
      return { ok: res.statusCode < 400, status: res.statusCode, statusText: '', text: async () => res.body };
    };
    const client = createClient({ baseUrl: 'http://master', token: owner, fetch, validateResponses: true });
    const page = await client.ops.listTasks({
      params: { id: 'sync-music' },
      query: { filter: { priority: { gte: '2' } }, limit: 1 },
    });
    expect(page.items.map((t) => t.key)).toEqual(['SM-1']);
    const rest = await client.ops.listTasks({
      params: { id: 'sync-music' },
      query: { filter: { priority: { gte: '2' } }, cursor: page.next_cursor ?? '', fields: 'key' },
    });
    expect(rest.items).toEqual([{ key: 'SM-3' }]);
  });
});

describe('other list endpoints follow the same conventions', () => {
  it('projects: pages, filters, projects fields; a project controller sees only its project', async () => {
    for (const slug of ['p-two', 'p-three']) await post('/projects', { slug, name: slug.toUpperCase() });
    const pages = await walk<Project>('/projects?limit=2');
    expect(pages.flat().map((p) => p.slug)).toEqual(['sync-music', 'p-two', 'p-three']);
    expect((await get<Page<Project>>('/projects?filter[name][contains]=two')).body.items).toHaveLength(1);
    expect((await get<Page<object>>('/projects?fields=slug&limit=1')).body.items).toEqual([{ slug: 'sync-music' }]);
    expect((await get<Page<Project>>('/projects', ctl)).body.items.map((p) => p.slug)).toEqual(['sync-music']);
  });

  it('tokens and secrets', async () => {
    for (let i = 0; i < 3; i++) await post('/tokens', { scope: 'owner', name: `t${i}` });
    const tok = await walk<{ name: string }>('/tokens?limit=2&filter[name][contains]=t');
    expect(tok.flat().map((t) => t.name)).toEqual(['t0', 't1', 't2']);
    for (const name of ['B_KEY', 'A_KEY', 'C_KEY']) await post('/secrets', { name, value: 'v' });
    const sec = await walk<{ name: string }>('/secrets?limit=2');
    expect(sec.flat().map((s) => s.name)).toEqual(['A_KEY', 'B_KEY', 'C_KEY']);
    expect((await get<Page<object>>('/secrets?fields=name&filter[name]=B_KEY')).body.items).toEqual([
      { name: 'B_KEY' },
    ]);
  });

  it('history: newest first, cursor by version, filter by op', async () => {
    const t = await createTask({ title: 'v1' });
    for (const title of ['v2', 'v3', 'v4']) {
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/tasks/${t.key}`,
        headers: { authorization: `Bearer ${owner}` },
        payload: { title },
      });
    }
    const pages = await walk<{ version: number }>(`/history?entity=task&id=${t.key}&limit=3`);
    expect(pages.map((p) => p.map((h) => h.version))).toEqual([[4, 3, 2], [1]]);
    const created = await get<Page<{ version: number }>>(`/history?entity=task&id=${t.key}&filter[op]=create`);
    expect(created.body.items.map((h) => h.version)).toEqual([1]);
  });

  it('activity: cursor pages newest first (database paging), fields projection', async () => {
    for (let i = 0; i < 5; i++) await createTask({ title: `t${i}` });
    const pages = await walk<{ seq: number }>('/activity?limit=2&type=task.created');
    const seqs = pages.flat().map((e) => e.seq);
    expect(seqs).toHaveLength(5);
    expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);
    expect((await get<Page<object>>('/activity?limit=1&fields=type')).body.items).toEqual([{ type: 'task.created' }]);
    expect((await get<ErrorBody>('/activity?filter[type]=x')).status).toBe(400);
  });
});
