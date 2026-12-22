/**
 * VM-2222 (apix-search-pages-repeat): the pages of `GET /search?offset=` repeat some hits and leave others out when
 * hits have the same rank: each page takes its best rows in the order of the index (an edited row moves to its end)
 * and then sorts them by id, so page 2 is cut from another order than page 1.
 * Expected: `offset` = "skips that many merged hits, pages of one list" (API.md, GET /search, VM-699), every hit once.
 */
import type { SearchResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode).toBeLessThan(300);
  return res.json();
};

/** Twelve tasks with the word in their title; `edited`: the first five get a label later, as in any triage. */
async function tasks(word: string, edited: boolean): Promise<string[]> {
  const keys: string[] = [];
  for (let i = 0; i < 12; i++) {
    const title = `${word} ${String.fromCharCode(97 + i)}`;
    keys.push((await call('POST', `/projects/${project}/tasks`, { title, allow_duplicate: true })).key);
  }
  if (edited) for (const key of keys.slice(0, 5)) await call('PATCH', `/tasks/${key}`, { labels: ['web'] });
  return keys;
}
async function paged(word: string): Promise<(string | null)[]> {
  const seen: (string | null)[] = [];
  for (let offset = 0; offset < 12; offset += 4) {
    const q = `types=task&q=${encodeURIComponent(word)}&limit=4&offset=${offset}`;
    seen.push(...((await call('GET', `/search?${q}`)) as SearchResult).items.map((i) => i.key));
  }
  return seen.sort();
}

it('control: the pages list every task once while none was edited', async () => {
  const keys = await tasks('发票导出', false);
  expect(await paged('发票')).toEqual(keys.sort());
});

it('the pages list every task once after some were edited (a word of a script without spaces)', async () => {
  const keys = await tasks('发票导出', true);
  expect(await paged('发票')).toEqual(keys.sort());
});

it('the pages list every task once after some titles were corrected (plain words of equal length)', async () => {
  const keys = await tasks('invoice page', false);
  for (const key of keys.slice(0, 5)) await call('PATCH', `/tasks/${key}`, { title: `Invoice page ${key.slice(-1)}` });
  expect(await paged('invoice')).toEqual(keys.sort());
});
