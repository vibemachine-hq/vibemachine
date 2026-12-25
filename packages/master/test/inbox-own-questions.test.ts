/**
 * The master's own questions wait for the owner (VM-2487): a runbook that asks first ("Run runbook X now?" each time) and
 * a pause point ("Paused: … check and resume", linked to tasks that are done) are not stale items (SPEC Stale items). The
 * inbox sweep closed them an hour later: the runbook did not run, the project stayed paused with an empty inbox.
 */
import type { InboxItem, Schedule, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const MIN = 60_000;
let db: MasterDatabase;
let app: FastifyInstance;
let secret: string;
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
  await call('POST', '/projects', { name: 'Shop', slug: 'shop' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

describe('a runbook that asks first', () => {
  let schedule: string;
  const open = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.type === 'question');
  /** The schedule fires; returns its open question. */
  async function fire(): Promise<InboxItem> {
    await call('POST', `/schedules/${schedule}/run`);
    expect(open()).toHaveLength(1);
    return open()[0]!;
  }

  beforeEach(async () => {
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

  it('control: the first question waits for the owner', async () => {
    const first = await fire();
    hourLater();
    expect(db.repos.inbox.get(first.id)).toMatchObject({ status: 'open' });
  });

  it.each(['skip', 'snooze'])(
    'the next question waits for the owner too (the first was answered: %s)',
    async (option) => {
      await call('POST', `/inbox/${(await fire()).id}/answer`, { option });
      clock += 7 * 24 * 60 * MIN;
      const second = await fire();
      hourLater();
      const { status, thread } = db.repos.inbox.get(second.id)!;
      expect({ status, thread: thread.map((t) => t.text) }).toEqual({ status: 'open', thread: [] });
    },
  );
});

describe('a pause point', () => {
  const project = () => db.repos.projects.resolve('shop')!;
  const question = () => db.repos.inbox.list({ project_id: project().id, type: 'question' })[0]!;
  const finish = async (t: Task) => {
    for (const s of ['start', 'review', 'verify']) await call('POST', `/tasks/${t.key}/${s}`, {});
  };

  /** The question is open after the hour, the project still paused. */
  const expectStillOpen = () => {
    hourLater();
    const { status, thread } = question();
    expect({ project: project().status, status, thread: thread.map((x) => x.text) }).toEqual({
      project: 'paused',
      status: 'open',
      thread: [],
    });
  };
  const pausePoint = async (point: object) => {
    await call('POST', '/projects/shop/pause-points', point);
  };

  it('control: the question of the first pause after a cycle stays', async () => {
    await pausePoint({ after_cycle: true });
    await expect.poll(() => project().status).toBe('paused');
    expectStillOpen();
  });

  it('the question of a pause point after a task stays while the project is paused', async () => {
    const t = await call<Task>('POST', '/projects/shop/tasks', { title: 'Checkout page' });
    await pausePoint({ after_tasks: [t.key] });
    await finish(t);
    await expect.poll(() => project().status).toBe('paused');
    expectStillOpen();
  });

  it('the question of the second pause after a cycle stays, the first was answered a day ago', async () => {
    await pausePoint({ after_cycle: true });
    await expect.poll(() => project().status).toBe('paused');
    await call('POST', `/inbox/${question().id}/answer`, { option: 'resume' });
    expect(project().status).toBe('active');
    clock += 24 * 60 * MIN;
    await pausePoint({ after_cycle: true });
    await expect.poll(() => project().status).toBe('paused');
    expectStillOpen();
  });
});
