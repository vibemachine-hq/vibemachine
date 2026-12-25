/**
 * Memory lists read page by page show every entry once (VM-2498, found by bug hunt VM-2222): a search while other entries
 * are saved, which moves every search rank, and the review queue while its facts are confirmed.
 */
import type { Memory } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RankedPages } from '../src/api/ranked-pages.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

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

// The review queue (`review=1`, `vibem memory review`) pages by the position in the queue.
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

describe('RankedPages', () => {
  type Hit = { id: string; rank: number };
  const of = { id: (h: Hit) => h.id, rank: (h: Hit) => h.rank };
  const hits = (...ids: string[]): Hit[] => ids.map((id, i) => ({ id, rank: i }));
  const ids = (p: { items: Hit[] }) => p.items.map((h) => h.id);

  it('keeps the order of the first page, leaves out hits that are gone and ends with null', () => {
    const pages = new RankedPages();
    const first = pages.page(hits('a', 'b', 'c', 'd', 'e'), { limit: 2 }, null, of);
    expect(ids(first)).toEqual(['a', 'b']);
    // The order turned round, `c` was deleted and `n` is new.
    const second = pages.page(hits('n', 'e', 'd', 'b', 'a'), { limit: 1, cursor: first.next_cursor! }, null, of);
    expect(ids(second)).toEqual(['d']);
    const third = pages.page(hits('e', 'd', 'b', 'a'), { limit: 1, cursor: second.next_cursor! }, null, of);
    expect(ids(third)).toEqual(['e']);
    expect(third.next_cursor).toBeNull();
    // A page can be asked for again.
    expect(ids(pages.page(hits('d', 'e'), { limit: 1, cursor: first.next_cursor! }, null, of))).toEqual(['d']);
  });

  it('goes on behind the last hit when the order is no longer kept', () => {
    const all = hits('a', 'b', 'c', 'd');
    const first = new RankedPages().page(all, { limit: 2 }, null, of);
    const restarted = new RankedPages();
    const second = restarted.page(all, { limit: 1, cursor: first.next_cursor! }, null, of);
    expect(ids(second)).toEqual(['c']);
    expect(ids(restarted.page(all, { limit: 1, cursor: second.next_cursor! }, null, of))).toEqual(['d']);
  });

  it('refuses a cursor of another list', () => {
    const cursor = Buffer.from(JSON.stringify([-1.5, 'a'])).toString('base64url');
    expect(() => new RankedPages().page(hits('a'), { cursor }, null, of)).toThrow('invalid cursor');
  });
});
