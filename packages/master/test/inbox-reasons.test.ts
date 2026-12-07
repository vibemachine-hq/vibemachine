// Reasons of negative answers (task VM-931): Decline, Reject, Failed, Change, Discard with a text put the reason into
// the item's thread and note it on each linked task the answer did not move (a move carries it as its own note);
// positive answers, answers without a text and auto-resolved defaults add nothing.
import type { InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = InboxItem>(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as T;
}
const task = (title: string) => call<Task>('POST', `/projects/${project.slug}/tasks`, { title });
const notes = async (t: Task) =>
  (
    await call<{ items: { task_id: string | null; summary: string; data: Record<string, unknown> }[] }>(
      'GET',
      `/activity?project=${project.id}&type=task.updated&limit=200`,
    )
  ).items.filter((e) => e.task_id === t.id && e.data.action === 'note');

const REASON = 'Not a duplicate: SH-180 covers the refunds endpoint';

describe('negative answers carry their reason (VM-931)', () => {
  it('Declined with a reason: in the thread and noted on the linked task', async () => {
    const t = await task('Stripe webhooks');
    const item = await call('POST', '/inbox', {
      project_id: project.id,
      type: 'question',
      title: 'Cancel SH-180? It duplicates SH-214',
      options: [
        { key: 'done', label: 'Done — cancel SH-180' },
        { key: 'declined', label: 'Declined' },
      ],
      task_ids: [t.key],
    });
    const answered = await call('POST', `/inbox/${item.id}/answer`, { option: 'declined', text: REASON });
    expect(answered.answer).toMatchObject({ option: 'declined', text: REASON, by: 'owner' });
    expect(answered.thread.at(-1)).toMatchObject({ by: 'owner', text: `Declined: ${REASON}` });
    const n = await notes(t);
    expect(n).toHaveLength(1);
    expect(n[0]!.data).toMatchObject({ note: `Declined: ${REASON}`, inbox_item: item.id });
    expect(n[0]!.summary).toContain(`answered "Cancel SH-180? It duplicates SH-214" — Declined: ${REASON}`);
  });

  it('Reject on a gated approval: the reason is in the thread, the task gets the note', async () => {
    const t = await task('Release 2.4');
    const item = await call('POST', '/inbox', {
      project_id: project.id,
      type: 'approval',
      gate: 'publish',
      title: 'Deploy shop 2.4.0 to prod',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      task_ids: [t.key],
    });
    const answered = await call('POST', `/inbox/${item.id}/answer`, {
      option: 'reject',
      text: 'Wait for the freeze to end on Monday',
    });
    expect(answered.thread.at(-1)).toMatchObject({ text: 'Reject: Wait for the freeze to end on Monday' });
    expect(await notes(t)).toHaveLength(1);
  });

  it('an answer that moves the task keeps its own note: no second one', async () => {
    const t = await task('Mobile checkout');
    const item = await call('POST', '/inbox', {
      project_id: project.id,
      type: 'owner_task',
      title: 'Check the checkout on a real phone',
      options: [
        { key: 'done', label: 'Done — it works' },
        { key: 'failed', label: 'Failed' },
      ],
      task_ids: [t.key],
    });
    // The task waits on its owner check, so Failed sends it back to ready with the reason as that move's note.
    mdb.repos.tasks.update(t.id, { status: 'waiting', waiting_on: item.id });
    const why = 'Step 3: rotating the phone empties the cart';
    const answered = await call('POST', `/inbox/${item.id}/answer`, { option: 'failed', text: why });
    expect(answered.thread.some((e) => e.text === `Failed: ${why}`)).toBe(true);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).status).toBe('ready');
    expect(await notes(t)).toHaveLength(0);
  });

  it('positive answers and negative ones without a text add nothing', async () => {
    const t = await task('Retries');
    const ask = () =>
      call('POST', '/inbox', {
        project_id: project.id,
        type: 'approval',
        gate: 'publish',
        title: 'Deploy?',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
        task_ids: [t.key],
      });
    const a = await ask();
    expect((await call('POST', `/inbox/${a.id}/answer`, { option: 'approve', text: 'ship it' })).thread).toEqual([]);
    const b = await ask();
    expect((await call('POST', `/inbox/${b.id}/answer`, { option: 'reject' })).thread).toEqual([]);
    expect(await notes(t)).toHaveLength(0);
  });
});
