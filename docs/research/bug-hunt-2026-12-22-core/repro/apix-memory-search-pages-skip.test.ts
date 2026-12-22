/**
 * VM-2222 (apix-memory-search-pages-skip): the cursor of a memory search (`GET /projects/:id/memory?q=`) is the search
 * rank of the page's last entry. The rank depends on all memory entries of the master, so one saved in any project
 * between two pages moves every rank: the next page leaves out entries (or repeats them).
 * Expected: every match once (API.md "Lists": "items inserted or deleted while paging never shift a page").
 */
import type { Memory } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let secret: string;

async function call<T>(method: 'POST' | 'GET', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}

const note = (project: string, title: string, body: string) =>
  call('POST', `/projects/${project}/memory`, { kind: 'note', title, body });

/** Titles of all pages of the search, 4 entries a page; `between` runs after the first page. */
async function readAll(between: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { items: Memory[]; next_cursor: string | null } = await call(
      'GET',
      `/projects/shop/memory?q=invoice&limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    seen.push(...page.items.map((m) => m.title));
    if (!cursor) await between();
    cursor = page.next_cursor;
  } while (cursor);
  return seen.sort();
}

const TITLES = Array.from({ length: 12 }, (_, i) => `Entry ${String(i + 1).padStart(2, '0')}`);

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  secret = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  await call('POST', '/projects', { name: 'Shop', slug: 'shop' });
  await call('POST', '/projects', { name: 'Blog', slug: 'blog' });
  // Twelve matches of different length, so of different rank, and other entries.
  for (const [i, t] of TITLES.entries()) await note('shop', t, `invoice ${'some other words '.repeat(i + 1)}`);
  for (let i = 0; i < 20; i++) await note('shop', `Other ${i}`, 'about the header of the page');
});
afterEach(async () => {
  await app.close();
  db.close();
});

it('control: every match once when nothing is saved meanwhile', async () => {
  expect(await readAll(() => Promise.resolve())).toEqual(TITLES);
});

it.each([
  ['three entries without the word', 'about the colours of the blog'],
  ['three entries with the word', 'an invoice for the blog'],
])('every match once while another project saves %s', async (_, body) => {
  const titles = await readAll(async () => {
    for (let i = 0; i < 3; i++) await note('blog', `Blog ${i}`, body);
  });
  expect(titles).toEqual(TITLES);
});

// The second reader's case: the review queue (`review=1`, `vibem memory review`) pages by the position in the queue.
// A confirmed fact leaves the queue, so whoever confirms a page and asks for the next one passes over as many facts.
it('the review queue read page by page shows every fact when each page is confirmed before the next', async () => {
  const day25 = new Date(Date.now() - 25 * 86_400_000).toISOString();
  const facts: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const m: Memory = await call('POST', '/projects/blog/memory', { kind: 'fact', title: `Fact ${i}` });
    db.repos.memory.update(m.id, { reviewed_at: day25 } as never);
    facts.push(m.title);
  }
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { items: Memory[]; next_cursor: string | null } = await call(
      'GET',
      `/projects/blog/memory?review=true&limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    seen.push(...page.items.map((m) => m.title));
    for (const m of page.items) await call('POST', `/memory/${m.id}/confirm`, {});
    cursor = page.next_cursor;
  } while (cursor);
  expect(seen).toEqual(facts);
});
