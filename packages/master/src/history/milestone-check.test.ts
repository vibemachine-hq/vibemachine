/**
 * VM-2408 (found by bug hunt VM-2222): a revert or undo of a milestone put the old acceptance criteria back and kept the
 * passed check of the other ones, so it stayed done. It follows the rule of an edit: new criteria need a new check
 * (SPEC §4.4).
 */
import type { MilestoneView } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let controller: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  controller = tokens.create({ scope: `controller:${shop.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
  return res.json() as T;
}

/** A milestone whose criteria were relaxed from strict to loose, then checked and done. */
async function relaxedAndDone(creator = owner) {
  const input = { title: 'Checkout', acceptance: ['works offline'] };
  const m = await call<MilestoneView>('POST', '/projects/shop/milestones', input, creator);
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

it('an undo to other acceptance criteria needs a new check', async () => {
  const m = await relaxedAndDone(controller);
  await call('POST', '/history/undo', { actor: 'owner', since: '2000-01-01T00:00:00.000Z', dry_run: false });
  expect(await state(m.key)).toEqual(wanted);
});

it('a revert that leaves the criteria as they are keeps the check', async () => {
  const m = await relaxedAndDone();
  const before = db.repos.history.list('milestone', m.id, 1)[0]!.version;
  await call('PATCH', `/projects/shop/milestones/${m.key}`, { title: 'Checkout v2' });
  await call('POST', '/history/revert', { entity: 'milestone', id: m.id, version: before });
  expect(await call<MilestoneView>('GET', `/projects/shop/milestones/${m.key}`)).toMatchObject({
    title: 'Checkout',
    status: 'done',
    checked: { by: 'owner' },
  });
});
