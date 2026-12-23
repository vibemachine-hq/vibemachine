/**
 * VM-2222 (apix-runbook-question-goes-stale): a runbook that asks first asks the same question each time ("Run runbook
 * X now?"). From the second time on the inbox sweep takes it for a repeat of the answered one, marks it stale and closes
 * it an hour later: the runbook does not run and nobody decided that.
 * Expected: the question stays open until the owner answers it (SPEC 17.34 "Default for scheduled runbooks: ask first";
 * the runbook's text: "Skip waits for the next scheduled time; Snooze asks again in 24 hours"; SPEC 17.24, VM-934:
 * stale is "an open item nobody needs any more").
 */
import type { InboxItem, Schedule } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const MIN = 60_000;
let db: MasterDatabase;
let app: FastifyInstance;
let secret: string;
let schedule: string;
let clock: number;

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
const open = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.type === 'question');
/** The schedule fires; returns its open question. */
async function fire(): Promise<InboxItem> {
  await call('POST', `/schedules/${schedule}/run`);
  expect(open()).toHaveLength(1);
  return open()[0]!;
}
/** The minute sweep of the inbox now and after more than an hour. */
function hourLater(): void {
  app.inbox!.sweepStale();
  clock += 61 * MIN;
  app.inbox!.sweepStale();
}

beforeEach(async () => {
  clock = Date.parse('2026-12-07T09:00:00Z');
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  secret = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  await app.ready();
  await call('POST', '/projects', { name: 'Shop', slug: 'shop' });
  const rb = await call<{ id: string }>('POST', '/projects/shop/runbooks', { name: 'backup-check', prompt: 'check' });
  schedule = (
    await call<Schedule>('POST', '/schedules', {
      project: 'shop',
      name: 'weekly',
      cron: '0 9 * * 1',
      action: { kind: 'runbook', runbook_id: rb.id },
    })
  ).id;
});
afterEach(async () => {
  await app.close();
  db.close();
});

it('control: the first question waits for the owner', async () => {
  const first = await fire();
  hourLater();
  expect(db.repos.inbox.get(first.id)).toMatchObject({ status: 'open' });
});

it.each(['skip', 'snooze'])('the next question waits for the owner too (the first was answered: %s)', async (option) => {
  await call('POST', `/inbox/${(await fire()).id}/answer`, { option });
  clock += 7 * 24 * 60 * MIN;
  const second = await fire();
  hourLater();
  const { status, thread } = db.repos.inbox.get(second.id)!;
  expect({ status, thread: thread.map((t) => t.text) }).toEqual({ status: 'open', thread: [] });
});
