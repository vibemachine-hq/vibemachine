/**
 * Task 452 acceptance (decision 65): delete a project → trash (hidden, frozen), restore within the retention brings it
 * back; after the retention the purge job deletes the repo VibeMachine created on its provider, the node data (through
 * the node purge hook) and the DB rows, while an external remote is only unlinked; controllers get 403; the plan lists
 * exactly what goes.
 */
import type { ActivityEvent, DeletionPlan, Job, Pipeline, PipelineRunDetail, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('a pipeline run that still runs can be cancelled in the trash; nothing starts there (VM-3053)', async () => {
    const p = await setup();
    const yaml = `
name: deploy
triggers: [{type: manual}]
steps:
  - {name: check, target: {http: {url: 'http://127.0.0.1:1/'}}, retries: 10, retry_delay_seconds: 3600}
  - {name: ship, target: {http: {url: 'http://127.0.0.1:1/ship'}}}`;
    const made = await call<Pipeline>('POST', '/pipelines', { project: 'shop', yaml });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id } = (await call<PipelineRunDetail>('POST', `/pipelines/${made.body.id}/run`, {})).body;
    const read = async () => (await call<PipelineRunDetail>('GET', `/pipeline-runs/${id}`)).body;
    // The first attempt failed: the run waits an hour for the next one.
    await vi.waitFor(async () => expect((await read()).steps[0]).toMatchObject({ status: 'running', attempts: 1 }));
    expect((await call('DELETE', '/projects/shop', { confirm: 'shop' })).status).toBe(200);
    expect((await read()).status).toBe('running');

    const cancelled = await call('POST', `/pipeline-runs/${id}/cancel`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    await vi.waitFor(async () => expect((await read()).status).toBe('cancelled'));
    expect((await read()).steps.map((s) => s.status)).toEqual(['cancelled', 'cancelled']);
    expect(mdb.repos.projects.get(p.id)?.status).toBe('deleted');
    for (const url of [`/pipeline-runs/${id}/rerun`, `/pipelines/${made.body.id}/run`]) {
      const refused = await call('POST', url, {});
      expect([refused.status, refused.body.error.details?.reason], url).toEqual([409, 'project_deleted']);
    }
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

  it('the purge frees tasks of other projects that wait or depend on its tasks (VM-2360)', async () => {
    await setup();
    await call('POST', '/projects', { name: 'Blog' });
    const task = async (project: string, title: string, extra: object = {}) =>
      (await call<Task>('POST', `/projects/${project}/tasks`, { title, ...extra })).body;
    const asking = await task('blog', 'needs a feed');
    const { request } = (
      await call<{ request: Task }>('POST', '/projects/blog/requests', {
        to_project: 'shop',
        title: 'A feed',
        ref_task: asking.key,
      })
    ).body;
    const dependent = await task('blog', 'after the feed', { depends_on: [request.id] });
    expect(mdb.repos.tasks.get(asking.id)).toMatchObject({ status: 'waiting', waiting_on: request.id });

    await call('DELETE', '/projects/shop', { confirm: 'shop' });
    // Still restorable: nothing is given up yet.
    expect(mdb.repos.tasks.get(asking.id)?.status).toBe('waiting');
    const res = await call<{ job_id: string }>('POST', '/projects/shop/purge');
    expect((await waitJob(res.body.job_id)).status).toBe('succeeded');

    expect(mdb.repos.tasks.get(asking.id)).toMatchObject({ status: 'ready', waiting_on: null });
    expect(mdb.repos.tasks.get(asking.id)?.handoff).toBe(
      `Request ${request.key} was deleted: project Shop was deleted; decide how to continue without it.`,
    );
    expect(mdb.repos.tasks.get(dependent.id)?.depends_on).toEqual([]);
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

describe('a controller trashes a workshop it created itself (task VM-1423)', () => {
  type Confirm = Err & { error: { details?: { reason?: string; inbox_item_id?: string; refused_because?: string } } };

  it('records who created a project', async () => {
    expect((await call<Project>('POST', '/projects', { name: 'Mine' })).body.created_by).toEqual({
      kind: 'owner',
      id: null,
    });
    const made = await call<Project>('POST', '/projects', { name: 'Scratch', kind: 'workshop' }, globalCtl);
    expect(made.status).toBe(201);
    expect(made.body.created_by).toEqual({ kind: 'controller', id: 'global' });
  });

  it('its own workshop: a 409 confirmation card; once the owner approves, it is in the trash', async () => {
    await call<Project>('POST', '/projects', { name: 'Scratch', kind: 'workshop' }, globalCtl);
    // The plan is readable before it asks.
    expect((await call('GET', '/projects/scratch/deletion-plan', undefined, globalCtl)).status).toBe(200);
    const asked = await call<Confirm>('DELETE', '/projects/scratch', { confirm: 'scratch' }, globalCtl);
    expect([asked.status, asked.body.error.code]).toEqual([409, 'confirmation_required']);
    const item = asked.body.error.details!.inbox_item_id!;
    expect(mdb.repos.inbox.get(item)?.type).toBe('approval');
    expect((await call<Project>('GET', '/projects/scratch')).body.status).toBe('active');
    expect((await call('POST', `/inbox/${item}/answer`, { option: 'approve' })).status).toBe(200);
    for (let i = 0; i < 100 && (await call<Project>('GET', '/projects/scratch')).body.status !== 'deleted'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const trashed = (await call<Project>('GET', '/projects/scratch')).body;
    expect(trashed.status).toBe('deleted');
    // Restore stays the owner's.
    expect((await call('POST', '/projects/scratch/restore', undefined, globalCtl)).status).toBe(403);
    expect((await call('POST', '/projects/scratch/restore')).status).toBe(200);
  });

  it('any other project: 403 owner_only, before the owner is asked', async () => {
    await call<Project>('POST', '/projects', { name: 'Shop' });
    const other = await call<Confirm>('DELETE', '/projects/shop', { confirm: 'shop' }, globalCtl);
    expect([other.status, other.body.error.details?.reason]).toEqual([403, 'owner_only']);
    expect(other.body.error.details?.refused_because).toBe(
      'shop was not created by this controller: only the owner trashes it',
    );
    // A product project it created itself is not disposable either (archived ones are).
    await call<Project>('POST', '/projects', { name: 'Tool' }, globalCtl);
    const product = await call<Confirm>('DELETE', '/projects/tool', { confirm: 'tool' }, globalCtl);
    expect([product.status, product.body.error.details?.reason]).toEqual([403, 'owner_only']);
    expect(product.body.error.message).toContain('tool is a product project, not archived');
    expect(mdb.repos.inbox.list({}).filter((i) => i.type === 'approval')).toHaveLength(0);
    // The owner deletes any of them as before, without a card.
    expect((await call('DELETE', '/projects/shop', { confirm: 'shop' })).status).toBe(200);
  });

  it('projects.delete_own is listed with the permissions: the global controller allowed, the others denied', async () => {
    type View = { roles: { role: string; entries: { capability: string; value: string }[] }[] };
    const view = (await call<View>('GET', '/permissions')).body;
    const value = (role: string) =>
      view.roles.find((r) => r.role === role)?.entries.find((e) => e.capability === 'projects.delete_own')?.value;
    expect(value('global_controller')).toBe('allow');
    expect(value('project_controller')).toBe('deny');
    expect(value('dev')).toBe('deny');
  });
});
