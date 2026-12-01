// Owner checks (task VM-113): a run that cannot verify an acceptance criterion hands it to the owner — an
// `owner_task` inbox item linked to the task, the task waits on it; Done → done, Failed → ready with the note; test
// runs do not pick a waiting task.
import type { InboxItem, Project, Task, TaskNext } from '@vibem/shared';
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

beforeEach(async () => {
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
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(mode: 'dev' | 'test'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string } } };
}

async function inReview(title: string): Promise<Task> {
  const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title, acceptance: ['works on the Pi'] })).body;
  mdb.repos.tasks.update(t.id, { status: 'review' });
  return mdb.repos.tasks.get(t.id) as Task;
}

describe('owner checks (task VM-113)', () => {
  it('a test run hands the check to the owner; Done finishes the task, the item resolves', async () => {
    const t = await inReview('host integration test');
    const test = runToken('test');
    const res = await call<Task>(
      'POST',
      `/tasks/${t.key}/wait-owner`,
      {
        steps: 'Run `scripts/gitea-it.sh` on the host; it must end with "1 passed".',
        verified: 'Unit tests pass; docker is not available in the run (`docker ps`: command not found).',
      },
      test,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'waiting' });
    const item = mdb.repos.inbox.get(res.body.waiting_on!) as InboxItem;
    expect(item).toMatchObject({
      type: 'owner_task',
      status: 'open',
      task_ids: [t.id],
      title: `Owner check needed: ${t.key} host integration test`,
    });
    expect(item.options.map((o) => o.key)).toEqual(['done', 'failed']);
    expect(item.context).toContain('scripts/gitea-it.sh');
    expect(item.context).toContain('docker is not available in the run');
    // From a running run the master tried to push its branch (task VM-276): no node here, so the item says so.
    expect(item.context).toMatch(/## How to get this build\nThe run's work could not be pushed: /);
    expect(item.context.trimEnd()).toMatch(/Answer \*\*Done\*\*[^\n]*$/);

    // Test runs do not pick it up again while it waits.
    const next = (await call<TaskNext>('GET', '/projects/sync-music/tasks/next?mode=test', undefined, test)).body;
    expect(next.task?.key ?? null).not.toBe(t.key);
    // The run cannot answer for the owner.
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'done' }, test)).status).toBe(403);

    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'done', text: 'all green' })).status).toBe(200);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'done', waiting_on: null });
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('resolved');
  });

  it('Failed sends the task back to ready with the note (attempts + 1); only in_progress/review tasks can wait', async () => {
    const t = await inReview('flash the board');
    const waiting = (
      await call<Task>('POST', `/tasks/${t.key}/wait-owner`, { steps: 'Flash it and watch the LED' }, runToken('dev'))
    ).body;
    await call('POST', `/inbox/${waiting.waiting_on}/answer`, { option: 'failed', text: 'LED stays dark' });
    const back = mdb.repos.tasks.get(t.id)!;
    expect(back).toMatchObject({ status: 'ready', waiting_on: null, attempts: t.attempts + 1 });
    expect(back.handoff).toContain('Owner check failed: LED stays dark');

    const ready = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'not started' })).body;
    const refused = await call('POST', `/tasks/${ready.key}/wait-owner`, { steps: 'x' });
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'invalid_transition']);
    expect((await call('POST', `/tasks/${t.key}/wait-owner`, { steps: '  ' })).status).toBe(400);
  });
});
