/**
 * Task 452 acceptance (decision 65): delete a project → trash (hidden, frozen), restore within the retention brings it
 * back; after the retention the purge job deletes the repo VibeMachine created on its provider, the node data (through
 * the node purge hook) and the DB rows, while an external remote is only unlinked; controllers get 403; the plan lists
 * exactly what goes.
 */
import type { ActivityEvent, DeletionPlan, Job, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const DAY = 24 * 60 * 60 * 1000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let globalCtl: string;
let nowMs: number;

type Err = { error: { code: string; message: string; details?: { reason?: string } } };

beforeEach(async () => {
  nowMs = Date.parse('2026-11-27T12:00:00.000Z');
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
    now: () => nowMs,
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Err>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

async function setup(): Promise<Project> {
  const p = await call<Project>('POST', '/projects', { name: 'Shop' });
  expect(p.status).toBe(201);
  expect(
    (await call('POST', '/projects/shop/repos', { name: 'upstream', remote: 'https://example.com/acme/upstream.git' }))
      .status,
  ).toBe(201);
  expect((await call('POST', '/projects/shop/repos', { name: 'lib', path: 'lib' })).status).toBe(201);
  await call('POST', '/projects/shop/tasks', { title: 'first task' });
  await call('POST', '/secrets', { name: 'SHOP_ONLY', value: 'shop-secret-value-1', project_ids: [p.body.id] });
  return p.body;
}

async function waitJob(id: string): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const job = (await call<Job>('GET', `/jobs/${id}`)).body;
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('job did not finish');
}

describe('delete project with trash (task 452)', () => {
  it('plans, trashes, hides, freezes and restores a project', async () => {
    const p = await setup();
    const plan = (await call<DeletionPlan>('GET', '/projects/shop/deletion-plan?keep_repos=lib')).body;
    expect(Object.fromEntries(plan.repos.map((r) => [r.name, r.action]))).toEqual({
      workspace: 'delete',
      upstream: 'unlink',
      lib: 'keep',
    });
    expect(plan.db.tasks).toBe(1);
    expect(plan.db.automations).toBe(0);
    expect(plan.secrets).toEqual(['SHOP_ONLY']);
    expect(plan.retention_days).toBe(7);

    // Controllers cannot delete; the owner must type the slug or name.
    expect((await call('DELETE', '/projects/shop', { confirm: 'shop' }, globalCtl)).status).toBe(403);
    const wrong = await call('DELETE', '/projects/shop', { confirm: 'shopp' });
    expect([wrong.status, wrong.body.error.code]).toEqual([400, 'validation_failed']);

    const del = await call<Project>('DELETE', '/projects/shop', { confirm: 'Shop' });
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ status: 'deleted', deleted_at: '2026-11-27T12:00:00.000Z' });
    expect(del.body.purge_at).toBe(new Date(nowMs + 7 * DAY).toISOString());

    const listed = (await call<{ items: Project[] }>('GET', '/projects')).body.items.map((x) => x.slug);
    expect(listed).not.toContain('shop');
    const trashRes = await call<{ items: Project[] }>('GET', '/projects?filter[status]=deleted');
    expect(trashRes.status, JSON.stringify(trashRes.body)).toBe(200);
    const trash = trashRes.body.items.map((x) => x.slug);
    expect(trash).toEqual(['shop']);

    const frozen = await call('POST', '/projects/shop/tasks', { title: 'more' });
    expect([frozen.status, frozen.body.error.details?.reason]).toEqual([409, 'project_deleted']);
    expect((await call('POST', '/projects/shop/runs', { mode: 'dev' })).status).toBe(409);

    const restored = await call<Project>('POST', '/projects/shop/restore');
    expect(restored.body).toMatchObject({ status: 'active', deleted_at: null, purge_at: null });
    expect((await call('POST', '/projects/shop/tasks', { title: 'more' })).status).toBe(201);

    const types = (await call<{ items: ActivityEvent[] }>('GET', `/activity?project=${p.id}&limit=100`)).body.items.map(
      (e) => e.type,
    );
    expect(types).toEqual(expect.arrayContaining(['project.deleted', 'project.restored']));
  });

  it('purges after the retention: provider repo deleted unless kept, external remote untouched, rows gone', async () => {
    const p = await setup();
    const purged: string[] = [];
    (app.nodes as unknown as { purgeProject: (x: { id: string }) => Promise<string[]> }).purgeProject = async (x) => {
      purged.push(x.id);
      return ['node pi: removed 1 containers'];
    };
    const workspaceRepo = mdb.repos.repos.list(p.id).find((r) => r.name === 'workspace')!;
    const libRepo = mdb.repos.repos.list(p.id).find((r) => r.name === 'lib')!;
    const repoName = (remote: string) => /\/([^/]+?)(?:\.git)?$/.exec(remote)![1]!;
    expect(await git.getRepo(repoName(workspaceRepo.remote))).not.toBeNull();

    await call('DELETE', '/projects/shop', { confirm: 'shop', keep_repos: ['lib'] });
    // Not purged before the retention ends.
    expect((await call('POST', '/projects/shop/restore')).status).toBe(200);
    await call('DELETE', '/projects/shop', { confirm: 'shop', keep_repos: ['lib'] });
    nowMs += 8 * DAY;
    const res = await call<{ job_id: string }>('POST', '/projects/shop/purge');
    expect(res.status).toBe(202);
    const job = await waitJob(res.body.job_id);
    expect(job.status, JSON.stringify(job)).toBe('succeeded');

    expect(await git.getRepo(repoName(workspaceRepo.remote))).toBeNull();
    expect(await git.getRepo(repoName(libRepo.remote))).not.toBeNull();
    expect(purged).toEqual([p.id]);
    expect((await call('GET', '/projects/shop')).status).toBe(404);
    expect(mdb.repos.repos.list(p.id)).toEqual([]);
    expect(mdb.repos.tasks.list(p.id)).toEqual([]);
    expect(mdb.repos.secrets.get('SHOP_ONLY')).toBeUndefined();
    const purgedEvent = mdb.repos.events.list({ project_id: p.id, type: 'project.purged' });
    expect(purgedEvent).toHaveLength(1);
    expect((purgedEvent[0]!.data as { repos_deleted: string[] }).repos_deleted).toEqual([
      repoName(workspaceRepo.remote),
    ]);
  });

  it('refuses the internal project, a project with live runs, and restore/purge outside the trash', async () => {
    const p = await setup();
    mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const live = await call('DELETE', '/projects/shop', { confirm: 'shop' });
    expect([live.status, live.body.error.details?.reason]).toEqual([409, 'live_runs']);
    expect((await call('POST', '/projects/shop/restore')).status).toBe(409);
    expect((await call('POST', '/projects/shop/purge')).status).toBe(409);
    const internal = mdb.repos.projects.create({
      slug: 'global-controller',
      name: 'Global controller',
      internal: true,
    });
    expect((await call('DELETE', `/projects/${internal.id}`, { confirm: 'global-controller' })).status).toBe(409);
  });
});
