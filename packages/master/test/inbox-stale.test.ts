// Stale inbox items (task VM-934): open items whose tasks are all done or cancelled, whose asking run ended (no task),
// or that repeat an answered question are marked stale by the sweep; with `inbox.stale: auto` (default) they resolve
// themselves with a note after `inbox.stale_resolve_minutes`, with `mark` they stay until "Clear stale".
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
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;
const MIN = 60_000;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T12:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T = InboxItem>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const getItem = async (id: string) => (await call('GET', `/inbox/${id}`)).body;

const options = [
  { key: 'a', label: 'Yes' },
  { key: 'b', label: 'No' },
];
const ask = (body: object, bearer = owner) => call('POST', '/inbox', body, bearer);
const sweep = () => app.inbox!.sweepStale();
const setStatus = (key: string, status: Task['status']) => {
  const t = mdb.repos.tasks.resolve(key)!;
  mdb.repos.tasks.update(t.id, { status } as never);
};
const newTask = async (title: string) => (await call<Task>('POST', '/projects/sync-music/tasks', { title })).body;

describe('stale items', () => {
  it('marks an item whose task is done and resolves it after the delay, with a note', async () => {
    const t = await newTask('storage');
    const q = (await ask({ type: 'question', title: 'Which DB?', options, task_ids: [t.key], project_id: project.id }))
      .body;
    expect(sweep()).toEqual({ marked: 0, resolved: 0 });
    setStatus(t.key, 'done');
    expect(sweep()).toEqual({ marked: 1, resolved: 0 });
    const marked = await getItem(q.id);
    expect(marked).toMatchObject({
      status: 'open',
      stale_reason: `${t.key} is done`,
      stale_at: new Date(clock).toISOString(),
    });
    clock += 59 * MIN;
    expect(sweep()).toEqual({ marked: 0, resolved: 0 });
    clock += MIN;
    expect(sweep()).toEqual({ marked: 0, resolved: 1 });
    const done = await getItem(q.id);
    expect(done.status).toBe('resolved');
    expect(done.thread.at(-1)).toMatchObject({ by: 'auto', text: `Resolved as stale: ${t.key} is done.` });
  });

  it('clears the mark when the task is reopened; mark-only keeps items until Clear stale', async () => {
    expect((await call('PATCH', '/projects/sync-music/config', { inbox: { stale: 'mark' } })).status).toBe(200);
    const t = await newTask('cache');
    const q = (await ask({ type: 'decision', title: 'Cache?', options, task_ids: [t.key], project_id: project.id }))
      .body;
    setStatus(t.key, 'cancelled');
    sweep();
    expect((await getItem(q.id)).stale_reason).toBe(`${t.key} is cancelled`);
    setStatus(t.key, 'ready');
    sweep();
    expect((await getItem(q.id)).stale_reason).toBeNull();
    setStatus(t.key, 'done');
    sweep();
    clock += 24 * 60 * MIN;
    sweep();
    expect((await getItem(q.id)).status).toBe('open');

    const cleared = await call<{ items: InboxItem[] }>('POST', '/inbox/stale/clear', { project: 'sync-music' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.items.map((i) => i.id)).toEqual([q.id]);
    const item = await getItem(q.id);
    expect(item.status).toBe('resolved');
    expect(item.thread.at(-1)?.text).toBe(`Resolved as stale by owner: ${t.key} is done.`);
    expect((await call<{ items: InboxItem[] }>('POST', '/inbox/stale/clear', {})).body.items).toEqual([]);
  });

  it('marks a task-less question of an ended run, and a repeat of an answered question; leaves the rest', async () => {
    const dev = runToken();
    const runId = mdb.repos.runs.list({ project_id: project.id })[0]!.id;
    const fromRun = (await ask({ type: 'question', title: 'Port?', options }, dev)).body;
    const blocking = await newTask('blocked work');
    const withTask = (await ask({ type: 'question', title: 'Keep?', options, task_ids: [blocking.key] }, dev)).body;
    const request = (
      await ask(
        {
          type: 'question',
          title: 'Cancel VM-1?',
          options: [
            { key: 'done', label: 'Done' },
            { key: 'declined', label: 'Declined' },
          ],
        },
        dev,
      )
    ).body;
    const first = (await ask({ type: 'question', title: 'Use Postgres?', options, project_id: project.id })).body;
    await call('POST', `/inbox/${first.id}/answer`, { option: 'a' });
    const again = (await ask({ type: 'question', title: 'use postgres', options, project_id: project.id })).body;
    // A controller request is about its own occasion: the same title again is no repeat (VM-2487).
    const doneOrNot = [
      { key: 'done', label: 'Done' },
      { key: 'declined', label: 'Declined' },
    ];
    const askAgain = { type: 'question', title: 'Rerun CI', options: doneOrNot, project_id: project.id };
    await call('POST', `/inbox/${(await ask(askAgain)).body.id}/answer`, { option: 'done' });
    const secondRequest = (await ask(askAgain)).body;
    const health = mdb.repos.inbox.create({ project_id: project.id, type: 'health', title: 'disk', run_id: runId });
    sweep();
    expect((await getItem(fromRun.id)).stale_reason).toBeNull();
    expect((await getItem(secondRequest.id)).stale_reason).toBeNull();
    expect((await getItem(again.id)).stale_reason).toBe(`the same question was answered in ${first.id}`);

    mdb.repos.runs.update(runId, { status: 'succeeded' } as never);
    sweep();
    expect((await getItem(fromRun.id)).stale_reason).toBe('the run that asked ended without the answer');
    expect((await getItem(withTask.id)).stale_reason).toBeNull();
    expect((await getItem(request.id)).stale_reason).toBeNull();
    expect((await getItem(health.id)).stale_reason).toBeNull();
    const listed = (await call<{ items: InboxItem[] }>('GET', '/inbox?status=open')).body.items;
    expect(
      listed
        .filter((i) => i.stale_reason)
        .map((i) => i.id)
        .sort(),
    ).toEqual([fromRun.id, again.id].sort());
  });

  it('an approval whose gate has a hook stays approvable after its run ended; one without a hook goes stale (VM-1807)', async () => {
    // GateHooks notes "Approving still calls the publish hook" when the run ends (task 314): the sweep must not resolve it.
    mdb.repos.config.put({ gate_hooks: { publish: { webhook: 'https://ci.example.com/hooks/publish' } } } as never);
    const dev = runToken();
    const runId = mdb.repos.runs.list({ project_id: project.id })[0]!.id;
    const approve = [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ];
    const hooked = (await ask({ type: 'approval', gate: 'publish', title: 'Publish v1.2', options: approve }, dev))
      .body;
    const plain = (await ask({ type: 'approval', gate: 'delete_data', title: 'Drop old rows', options: approve }, dev))
      .body;
    mdb.repos.runs.update(runId, { status: 'succeeded', ended_at: new Date(clock).toISOString() } as never);
    sweep();
    clock += 61 * MIN;
    sweep();
    expect(await getItem(hooked.id)).toMatchObject({ status: 'open', stale_reason: null });
    expect((await getItem(plain.id)).stale_reason).toBe('the run that asked ended without the answer');
    expect((await call('POST', `/inbox/${hooked.id}/answer`, { option: 'approve' })).status).toBe(200);
  });
});
