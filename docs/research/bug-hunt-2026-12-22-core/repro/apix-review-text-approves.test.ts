/**
 * VM-2222 (apix-review-text-approves): the owner answers the review card of a verified task ("Approve SHO-1: ...") with
 * a text and no option, e.g. "the totals are wrong". The master reads it as the default option: the task is done.
 * Expected: only `approve` finishes it (API.md "Inbox": "option `approve` -> task `done`, otherwise `reject` (back to
 * `ready`, attempts + 1, the text as rejection note)"), as for design reviews and owner checks.
 */
import type { InboxItem, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const REASON = 'The totals are wrong for orders with a discount';
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let controller: string;
let task: Task;
let item: InboxItem;

async function call<T>(method: 'POST' | 'GET', url: string, payload?: object, secret = owner): Promise<T> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as T;
}

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const project = await call<{ id: string }>('POST', '/projects', { name: 'Shop', slug: 'shop' });
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
  // Verified by the tests; the project wants the owner's review.
  task = await call('POST', '/projects/shop/tasks', { title: 'Order totals', owner_review: true });
  for (const s of ['start', 'review', 'verify']) await call('POST', `/tasks/${task.key}/${s}`, {});
  item = db.repos.inbox.list({ status: 'open', type: 'approval' })[0]!;
  expect(db.repos.tasks.get(task.id)!.status).toBe('verified');
});
afterEach(async () => {
  await app.close();
  db.close();
});

const after = () => {
  const t = db.repos.tasks.get(task.id)!;
  return { status: t.status, attempts: t.attempts, told: (t.handoff ?? '').includes(REASON) };
};
const rejected = { status: 'ready', attempts: 1, told: true };

it('control: Reject with the text sends the task back', async () => {
  await call('POST', `/inbox/${item.id}/answer`, { option: 'reject', text: REASON });
  expect(after()).toEqual(rejected);
});

it('a text without an option does not approve the task (vibem inbox answer <id> -m "...")', async () => {
  await call('POST', `/inbox/${item.id}/answer`, { text: REASON });
  expect(after()).toEqual(rejected);
});

it("applying the controller's suggested note does not approve the task", async () => {
  const suggested = await call<InboxItem>('POST', `/inbox/${item.id}/suggestion`, { text: REASON }, controller);
  // What Apply in the inbox sends (packages/web/src/pages/inbox/pending.ts): the suggestion's option and text.
  const { option, text } = suggested.suggestion!;
  await call('POST', `/inbox/${item.id}/answer`, { ...(option ? { option } : {}), ...(text ? { text } : {}) });
  expect(after()).toEqual(rejected);
});
