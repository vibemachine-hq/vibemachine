// VM-2222: "Ask again in 24 h" on a scheduled runbook's question is lost with the next config change or master restart:
// app.ts calls `ScheduleService.recompute` on every `config.changed` event and at start, which puts `next_run_at` back
// on the cron time, days later.
// Expected: SPEC §17.34 "Ask again in 24 h (the schedule's next fire moves to 24 h from now unless its regular time is
// sooner; the cron cadence resumes after it)". Through the API of a real master.
import type { InboxItem, Schedule } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let secret: string;
let id: string;
let regular: string;

const boot = async () => {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
  });
  await app.ready();
};
async function call<T>(method: 'POST' | 'PATCH', url: string, payload?: object): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}
const next = () => mdb.repos.schedules.get(id)!.next_run_at!;
const inHours = () => Math.round((Date.parse(next()) - Date.now()) / HOUR);

beforeEach(async () => {
  mdb = memoryDb();
  secret = new TokenService({ repos: mdb.repos }).create({ scope: 'owner' }).secret;
  await boot();
  await call('POST', '/projects', { name: 'Shop', slug: 'shop' });
  const rb = await call<{ id: string }>('POST', '/projects/shop/runbooks', {
    name: 'Backup check',
    prompt: 'check the backups',
    policy: 'ask',
  });
  // Weekly, its regular time four days from now.
  const day = new Date(Date.now() + 4 * 24 * HOUR).getUTCDay();
  const s = await call<Schedule>('POST', '/schedules', {
    project: 'shop',
    name: 'weekly',
    cron: `0 9 * * ${day}`,
    action: { kind: 'runbook', runbook_id: rb.id },
  });
  id = s.id;
  regular = next();
  // It fires and asks; the owner answers "Ask again in 24 h".
  await call('POST', `/schedules/${id}/run`);
  const item = mdb.repos.inbox.list({ status: 'open' }).find((i) => i.created_by === `schedule:${id}`) as InboxItem;
  await call('POST', `/inbox/${item.id}/answer`, { option: 'snooze' });
  await expect.poll(inHours).toBe(24);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

it('control: the regular time is days later', () => {
  expect(Date.parse(regular) - Date.now()).toBeGreaterThan(48 * HOUR);
});

it('a change of an unrelated setting keeps the snooze', async () => {
  await call('PATCH', '/config', { review: { stale_after_hours: 8 } });
  expect({ in_hours: inHours(), back_on_cron: next() === regular }).toEqual({ in_hours: 24, back_on_cron: false });
});

it("a change of another project's setting keeps the snooze", async () => {
  await call('POST', '/projects', { name: 'Blog', slug: 'blog' });
  await call('PATCH', '/projects/blog/config', { review: { stale_after_hours: 8 } });
  expect({ in_hours: inHours(), back_on_cron: next() === regular }).toEqual({ in_hours: 24, back_on_cron: false });
});

it('a master restart keeps the snooze', async () => {
  await app.close();
  await boot();
  expect({ in_hours: inHours(), back_on_cron: next() === regular }).toEqual({ in_hours: 24, back_on_cron: false });
});
