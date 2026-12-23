/**
 * VM-2222 (apix-search-runs-hidden): `GET /search` reads only the best `limit * 5` transcript lines and then keeps one
 * hit per run. A run that says the word often fills all of those lines, so the other runs that match are missing from
 * the result, on every page, while `counts.run` names them.
 * Expected: one hit per run for every run that matches, up to `limit` (API.md, GET /search: "one hit per run with its
 * best entry's seq"; `offset` = pages of one list; `counts` = hits over the whole match).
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
let node: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** A finished run whose transcript has `lines` text entries. */
function run(lines: string[]): string {
  const r = db.repos.runs.create({
    project_id: project,
    mode: 'dev',
    node_id: node,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [],
  });
  db.repos.transcriptIndex.add(
    r.id,
    lines.map((text, i) => ({ seq: i + 1, text })),
    lines.length,
  );
  return r.id;
}
async function search(qs: string): Promise<SearchResult> {
  const res = await app.inject({ url: `/api/v1/search?types=run&${qs}`, headers: { authorization: `Bearer ${owner}` } });
  expect(res.statusCode).toBe(200);
  return res.json();
}
const long = 'The checkout page was slow, so I looked at the invoice job and what it reads from the database.';

function seed(times: number): string[] {
  // One run that talks about the invoice in many short lines, and five that mention it once.
  const talker = run(Array.from({ length: times }, (_, i) => `Invoice step ${i + 1}.`));
  return [talker, ...Array.from({ length: 5 }, () => run([long]))];
}

it('control: finds all six runs while the first one mentions the word a few times', async () => {
  const runs = seed(10);
  const res = await search('q=invoice&limit=20');
  expect(res.counts.run).toBe(6);
  expect(new Set(res.items.map((i) => i.id))).toEqual(new Set(runs));
});

it('finds all six runs when one of them mentions the word 120 times', async () => {
  const runs = seed(120);
  const res = await search('q=invoice&limit=20');
  expect(res.counts.run).toBe(6);
  expect(new Set(res.items.map((i) => i.id))).toEqual(new Set(runs));
});

it('reaches every run by paging', async () => {
  const runs = seed(120);
  const seen: string[] = [];
  for (let offset = 0; offset < 6; offset += 2) {
    seen.push(...(await search(`q=invoice&limit=2&offset=${offset}`)).items.map((i) => i.id));
  }
  expect(new Set(seen)).toEqual(new Set(runs));
});
