import type { Project, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { canApproveUntrusted, TaskService } from './service.js';

/** Untrusted external content (VM-844): the mark, the approval gate on ready/start, `vibem next` skipping it. */
let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let controller: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

type Reply = Task & { error?: { code: string; message: string } };
async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Reply };
}
function devRun(taskIds: string[] = []) {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  });
  if (taskIds.length) mdb.repos.runs.update(r.id, { task_ids: taskIds });
  return tokens.create({ scope: `run:${r.id}` }).secret;
}
/** An issue task as the intake makes it: the system creates it, untrusted, asking for ready. */
function intakeTask(title = 'Crash on empty playlist'): Task {
  return mdb.repos.tasks.create({
    project_id: project.id,
    title,
    status: 'backlog',
    source: 'external:gitea',
    untrusted: true,
    external_url: 'https://gitea.example.com/acme/shop/issues/7',
    created_by: 'system',
  });
}

describe('untrusted tasks (VM-844)', () => {
  it('who approves: the owner and controllers, never runs, the system or inbox auto-answers', () => {
    expect(canApproveUntrusted({ kind: 'owner', actor: 'owner' })).toBe(true);
    expect(canApproveUntrusted({ kind: 'controller', actor: 'controller:global' })).toBe(true);
    expect(canApproveUntrusted({ kind: 'controller', actor: 'system' })).toBe(false);
    expect(canApproveUntrusted({ kind: 'controller', actor: 'auto' })).toBe(false);
    expect(canApproveUntrusted({ kind: 'run', actor: 'run:1', runId: '1', mode: 'dev' })).toBe(false);
  });

  it('the mark and the source link are on the task (API) and a run cannot clear the mark', async () => {
    const t = intakeTask();
    const shown = await call('GET', `/tasks/${t.key}`);
    expect(shown.body).toMatchObject({
      untrusted: true,
      external_url: 'https://gitea.example.com/acme/shop/issues/7',
      trust_approved_by: null,
      source: 'external:gitea',
    });
    const dev = devRun([t.id]);
    const cleared = await call('PATCH', `/tasks/${t.key}`, { untrusted: false }, dev);
    expect(cleared.status).toBe(403);
    expect(mdb.repos.tasks.get(t.id)?.untrusted).toBe(true);
  });

  it('a run marking its new task untrusted files it in the backlog; owner-created ready ones are approved', async () => {
    const dev = devRun();
    const filed = await call(
      'POST',
      '/projects/sync-music/tasks',
      { title: 'Quoted from a forum post', untrusted: true, status: 'ready' },
      dev,
    );
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect(filed.body).toMatchObject({ untrusted: true, status: 'backlog', trust_approved_by: null });
    const mine = await call('POST', '/projects/sync-music/tasks', {
      title: 'Pasted from an email',
      untrusted: true,
      external_url: 'https://example.com/mail/1',
    });
    expect(mine.body).toMatchObject({ untrusted: true, status: 'ready', trust_approved_by: 'owner' });
  });

  it('moving an untrusted task to ready needs the owner or a controller, which approves it', async () => {
    const t = intakeTask();
    const dev = devRun([t.id]);
    const byRun = await call('POST', `/tasks/${t.key}/reopen`, {}, dev);
    expect(byRun.status).toBe(403);
    const byRunPatch = await call('PATCH', `/tasks/${t.key}`, { status: 'ready', reason: 'please run this one' }, dev);
    expect(byRunPatch.status).toBe(403);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'backlog', trust_approved_by: null });

    const approved = await call(
      'PATCH',
      `/tasks/${t.key}`,
      { status: 'ready', reason: 'read the issue, it is a real bug' },
      controller,
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({ status: 'ready', untrusted: true });
    expect(approved.body.trust_approved_by).toMatch(/^controller/);
  });

  it('the system cannot make it ready; the reopen action by the owner approves it', async () => {
    const t = intakeTask();
    const svc = new TaskService({ db: mdb });
    expect(() => svc.act(t, 'reopen', { kind: 'controller', actor: 'system' })).toThrow(/untrusted external content/);
    const reopened = svc.act(t, 'reopen', { kind: 'owner', actor: 'owner' });
    expect(reopened).toMatchObject({ status: 'ready', trust_approved_by: 'owner' });
  });

  it('a ready untrusted task nobody approved is never handed out by next, and a run cannot start it', async () => {
    const t = intakeTask();
    // Reached ready behind the gate's back (an old row, a direct write): still no work for a run.
    mdb.repos.tasks.update(t.id, { status: 'ready' });
    const dev = devRun();
    const next = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/tasks/next?mode=dev`,
      headers: { authorization: `Bearer ${dev}` },
    });
    expect((next.json() as TaskNext).task).toBeNull();
    const start = await call('POST', `/tasks/${t.key}/start`, {}, dev);
    expect(start.status).toBe(403);
    expect(start.body.error?.code).toBe('untrusted_needs_approval');

    mdb.repos.tasks.update(t.id, { trust_approved_by: 'owner' });
    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/tasks/next?mode=dev`,
      headers: { authorization: `Bearer ${dev}` },
    });
    expect((after.json() as TaskNext).task?.key).toBe(t.key);
  });

  it('the owner clearing or setting the mark starts the approval over', async () => {
    const t = intakeTask();
    const set = await call('PATCH', `/tasks/${t.key}`, { untrusted: false });
    expect(set.body).toMatchObject({ untrusted: false, trust_approved_by: null });
    const ready = await call(
      'PATCH',
      `/tasks/${t.key}`,
      { status: 'ready', reason: 'trusted now, go ahead' },
      devRun(),
    );
    // Trusted now: the gate is gone (the run is still refused, but for the status field, not the trust).
    expect(ready.body.error?.code).not.toBe('untrusted_needs_approval');
  });
});
