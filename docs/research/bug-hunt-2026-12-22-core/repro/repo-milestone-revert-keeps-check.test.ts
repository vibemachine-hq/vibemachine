/**
 * VM-2222 (repo-milestone-revert-keeps-check): reverting a milestone writes the old acceptance criteria straight into
 * the repository, so the passed check of the other criteria stays and the milestone stays done.
 * Expected: the same change by an edit clears the check and opens the milestone (milestones/service.ts update(): "New
 * acceptance criteria need a new check"; SPEC 4.4).
 */
import type { MilestoneView } from '@vibem/shared';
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

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
  return res.json() as T;
}

/** A milestone whose criteria were relaxed from strict to loose, then checked and done. */
async function relaxedAndDone() {
  const m = await call<MilestoneView>('POST', '/projects/shop/milestones', {
    title: 'Checkout',
    acceptance: ['works offline'],
  });
  await call('PATCH', `/projects/shop/milestones/${m.key}`, { acceptance: ['works online'] });
  await call('POST', `/projects/shop/milestones/${m.key}/check`, { passed: true });
  expect(await call<MilestoneView>('GET', `/projects/shop/milestones/${m.key}`)).toMatchObject({ status: 'done' });
  return m;
}
const state = async (key: string) => {
  const { acceptance, status, checked } = await call<MilestoneView>('GET', `/projects/shop/milestones/${key}`);
  return { acceptance, status, checked };
};
const wanted = { acceptance: ['works offline'], status: 'open', checked: null };

it('a revert to other acceptance criteria needs a new check', async () => {
  const m = await relaxedAndDone();
  await call('POST', '/history/revert', { entity: 'milestone', id: m.id, version: 1 });
  expect(await state(m.key)).toEqual(wanted);
});

it('control: the same change as an edit needs a new check', async () => {
  const m = await relaxedAndDone();
  await call('PATCH', `/projects/shop/milestones/${m.key}`, { acceptance: ['works offline'] });
  expect(await state(m.key)).toEqual(wanted);
});
