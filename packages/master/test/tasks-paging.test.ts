// Task lists page in SQL when no in-memory filter applies (task 295): same items, order and cursors as the generic
// path, so clients can mix them; status/mode filters stay exact; next picks the same task as before.
import type { Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let projectId: string;

interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  projectId = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }).id;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  for (let i = 0; i < 60; i++) {
    const t = mdb.repos.tasks.create({ project_id: projectId, title: `Task ${i}`, priority: i % 3 } as never);
    if (i % 4 === 0) mdb.repos.tasks.update(t.id, { status: 'done' });
  }
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const get = async (url: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` } });
  return { status: res.statusCode, body: res.json() as Page<Task> };
};

/** Every page of a list, following `next_cursor`. */
async function all(base: string): Promise<{ keys: string[]; cursors: string[] }> {
  const keys: string[] = [];
  const cursors: string[] = [];
  let cursor: string | null = null;
  do {
    const sep = base.includes('?') ? '&' : '?';
    const r = await get(`${base}${sep}limit=7${cursor ? `&cursor=${cursor}` : ''}`);
    expect(r.status).toBe(200);
    keys.push(...r.body.items.map((t) => t.key));
    cursor = r.body.next_cursor;
    if (cursor) cursors.push(cursor);
  } while (cursor);
  return { keys, cursors };
}

describe('SQL paging of task lists (task 295)', () => {
  it('pages in key order with the same items and cursors as the in-memory path', async () => {
    const fast = await all('/projects/alpha/tasks');
    // A filter that matches everything forces the generic in-memory path.
    const generic = await all('/projects/alpha/tasks?filter[priority][gte]=0');
    expect(fast.keys).toHaveLength(60);
    expect(fast.keys).toEqual(generic.keys);
    expect(fast.cursors).toEqual(generic.cursors);
    expect(fast.keys.slice(0, 3)).toEqual(['ALP-1', 'ALP-2', 'ALP-3']);
    // Cursors work across both paths.
    const page2 = await get(`/projects/alpha/tasks?limit=7&cursor=${generic.cursors[0]}`);
    expect(page2.body.items[0]!.key).toBe('ALP-8');
  });

  it('status filters stay exact; a bad cursor is a 400', async () => {
    const done = await all('/projects/alpha/tasks?status=done');
    const generic = await all('/projects/alpha/tasks?status=done&filter[priority][gte]=0');
    expect(done.keys).toHaveLength(15);
    expect(done.keys).toEqual(generic.keys);
    expect((await get('/projects/alpha/tasks?cursor=nope')).status).toBe(400);
  });
});
