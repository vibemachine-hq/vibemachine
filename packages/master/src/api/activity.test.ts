import type { ActivityEntry, ActivityEvent } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/bus.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let bus: EventBus;
let tokens: TokenService;
let owner: string;
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T10:00:00.000Z');
  mdb = createMasterDatabase({ path: ':memory:', clock: () => clock });
  bus = new EventBus({ repos: mdb.repos, now: () => clock });
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    events: bus,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const get = async (query: string, bearer = owner) => {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/activity${query}`,
    headers: { authorization: `Bearer ${bearer}` },
  });
  return { status: res.statusCode, items: (res.json() as { items?: ActivityEvent[] }).items ?? [], body: res.json() };
};
const types = (items: ActivityEvent[]) => items.map((e) => e.type);

describe('GET /activity (task 27)', () => {
  function seed() {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const b = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    bus.publish({ type: 'task.done', project_id: a.id, actor: 'run:1', summary: 'A-1 done' });
    clock += 60_000;
    bus.publish({ type: 'milestone.done', project_id: a.id, actor: 'controller:x', summary: 'M1 done' });
    clock += 60_000;
    bus.publish({ type: 'run.failed', project_id: b.id, actor: 'system', summary: 'tests failed' });
    clock += 60_000;
    bus.publish({ type: 'node.status', actor: 'node:n1', summary: 'node down', data: { status: 'offline' } });
    clock += 60_000;
    bus.publish({ type: 'tasks.imported', project_id: b.id, actor: 'owner', summary: 'not a task.* event' });
    return { a, b };
  }
  function seedUnderscored() {
    for (const type of ['git_provider.renamed', 'git_provider.created', 'account.login_done', 'gitxprovider.created']) {
      bus.publish({ type, actor: 'owner', summary: type });
      clock += 60_000;
    }
  }

  it('names the task, run and milestone of an entry that no longer exist (VM-2546)', async () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const task = mdb.repos.tasks.create({ project_id: p.id, title: 'T' } as never);
    const m = mdb.repos.milestones.create({ project_id: p.id, key: 'M1', title: 'M' } as never);
    const of = { project_id: p.id, actor: 'owner', summary: 's' };
    bus.publish({ ...of, type: 'task.created', task_id: task.id });
    bus.publish({ ...of, type: 'milestone.updated', data: { id: m.id } });
    bus.publish({ ...of, type: 'milestone.created', data: { milestone: { id: m.id } } });
    bus.publish({ ...of, type: 'run.ended', run_id: '01J00000000000000000000RVN' });
    const gone = async () =>
      ((await get('')).items as ActivityEntry[]).filter((e) => e.project_id === p.id).map((e) => [e.type, e.gone]);
    expect(await gone()).toEqual([
      ['run.ended', ['run']],
      ['milestone.created', undefined],
      ['milestone.updated', undefined],
      ['task.created', undefined],
    ]);
    mdb.repos.tasks.delete(task.id);
    mdb.repos.milestones.delete(m.id);
    expect(await gone()).toEqual([
      ['run.ended', ['run']],
      ['milestone.created', ['milestone']],
      ['milestone.updated', ['milestone']],
      ['task.created', ['task']],
    ]);
  });

  it('leaves job progress ticks out: one job is queued, started, succeeded (VM-383)', async () => {
    const job = { id: 'J1', kind: 'backup' };
    for (const change of ['queued', 'started', 'progress', 'progress', undefined]) {
      bus.publish({
        type: change === undefined ? 'job.finished' : change === 'queued' ? 'job.created' : 'job.updated',
        actor: 'system',
        summary: `job backup ${change ?? 'succeeded'}`,
        data: { job, ...(change && change !== 'queued' ? { change } : {}) },
      });
      clock += 1000;
    }
    const res = await get('?type=job');
    expect(res.items.map((e) => e.summary)).toEqual([
      'job backup succeeded',
      'job backup started',
      'job backup queued',
    ]);
  });

  it('without_jobs leaves a job kind out, a failed one stays; other jobs and events stay (VM-2817)', async () => {
    const publish = (type: string, kind: string, status: string) =>
      bus.publish({ type, actor: 'system', summary: `${kind} ${status}`, data: { job: { id: 'J1', kind, status } } });
    for (const kind of ['backup', 'prune']) {
      publish('job.created', kind, 'queued');
      publish('job.finished', kind, 'succeeded');
    }
    publish('job.finished', 'backup', 'failed');
    bus.publish({ type: 'job.updated', actor: 'system', summary: 'job without data' });
    bus.publish({ type: 'config.changed', actor: 'owner', summary: 'config' });
    const list = async (q: string) => (await get(q)).items.map((e) => e.summary);
    expect(await list('?without_jobs=backup')).toEqual([
      'config',
      'job without data',
      'backup failed',
      'prune succeeded',
      'prune queued',
    ]);
    expect(await list('?without_jobs=backup,prune&limit=2')).toEqual(['config', 'job without data']);
    expect(await list('')).toHaveLength(7);
  });

  it('lists newest first and filters by project (slug or id), type prefix and since', async () => {
    const { a, b } = seed();
    const all = await get('');
    expect(all.status).toBe(200);
    expect(types(all.items)).toEqual(['tasks.imported', 'node.status', 'run.failed', 'milestone.done', 'task.done']);
    expect(types((await get('?project=alpha')).items)).toEqual(['milestone.done', 'task.done']);
    expect(types((await get(`?project=${b.id}`)).items)).toEqual(['tasks.imported', 'run.failed']);
    // `task` matches task.* but not tasks.*; several types/prefixes are OR-ed.
    expect(types((await get('?type=task')).items)).toEqual(['task.done']);
    expect(types((await get('?type=task,node')).items)).toEqual(['node.status', 'task.done']);
    expect(types((await get('?type=milestone.done&project=alpha')).items)).toEqual(['milestone.done']);
    expect(types((await get('?since=2026-11-25T10:02:00.000Z')).items)).toEqual([
      'tasks.imported',
      'node.status',
      'run.failed',
    ]);
    expect(types((await get('?until=2026-11-25T10:02:00.000Z')).items)).toEqual(['milestone.done', 'task.done']);
    // Actor: exact, or a kind (`controller` matches `controller:x`, `run` does not match `runner`) (task 385).
    expect(types((await get('?actor=owner')).items)).toEqual(['tasks.imported']);
    expect(types((await get('?actor=controller')).items)).toEqual(['milestone.done']);
    expect(types((await get('?actor=run:1')).items)).toEqual(['task.done']);
    expect(types((await get('?actor=node')).items)).toEqual(['node.status']);
    expect(types((await get('?actor=sys')).items)).toEqual([]);
    expect((await get('?project=alpha')).items[0]).toMatchObject({
      project_id: a.id,
      actor: 'controller:x',
      summary: 'M1 done',
    });
  });

  it('leaves types and prefixes out before it counts the page (VM-2505)', async () => {
    seed();
    for (let i = 0; i < 50; i++) bus.publish({ type: 'config.changed', actor: 'owner', summary: `setting ${i}` });
    expect(types((await get('?without=config,node&limit=3')).items)).toEqual([
      'tasks.imported',
      'run.failed',
      'milestone.done',
    ]);
    // `task` is task.* and not tasks.*; it combines with the other filters.
    expect(types((await get('?without=config,task')).items)).toContain('tasks.imported');
    expect(types((await get('?project=alpha&without=task')).items)).toEqual(['milestone.done']);
    expect((await get('?without=Config')).status).toBe(400);
  });

  it('pages with limit and before_seq', async () => {
    seed();
    const p1 = await get('?limit=2');
    expect(types(p1.items)).toEqual(['tasks.imported', 'node.status']);
    const p2 = await get(`?limit=2&before_seq=${p1.items[1]?.seq}`);
    expect(types(p2.items)).toEqual(['run.failed', 'milestone.done']);
    const p3 = await get(`?limit=2&before_seq=${p2.items[1]?.seq}`);
    expect(types(p3.items)).toEqual(['task.done']);
  });

  it('filters types with underscores; `_` is not a wildcard (task VM-107)', async () => {
    seedUnderscored();
    expect(types((await get('?type=git_provider.renamed')).items)).toEqual(['git_provider.renamed']);
    expect(types((await get('?type=git_provider')).items)).toEqual(['git_provider.created', 'git_provider.renamed']);
    expect(types((await get('?type=account.login_done')).items)).toEqual(['account.login_done']);
  });

  it('validates the query', async () => {
    expect((await get('?project=nope')).status).toBe(404);
    for (const q of ['?type=Task', '?type=task..done', '?type=a%25', '?since=yesterday', '?limit=0', '?limit=501']) {
      expect((await get(q)).status, q).toBe(400);
    }
  });

  it('confines a project controller to its project; run, node and join tokens are refused', async () => {
    const { a, b } = seed();
    const ctl = tokens.create({ scope: `controller:${a.id}` }).secret;
    expect(types((await get('', ctl)).items)).toEqual(['milestone.done', 'task.done']);
    expect((await get('?project=beta', ctl)).status).toBe(403);
    expect(types((await get('?project=alpha&type=task', ctl)).items)).toEqual(['task.done']);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    expect((await get('', global)).items).toHaveLength(5);
    expect((await get(`?project=${b.id}`, global)).items).toHaveLength(2);
    const join = tokens.create({ scope: 'join' }).secret;
    expect((await get('', join)).status).toBe(403);
    const anon = await app.inject({ method: 'GET', url: '/api/v1/activity' });
    expect(anon.statusCode).toBe(401);
  });

  it('audits token creation and revocation without the secret', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tokens',
      headers: { authorization: `Bearer ${owner}` },
      payload: { scope: `controller:${a.id}`, name: 'ctl' },
    });
    expect(created.statusCode).toBe(201);
    const { token, secret } = created.json() as { token: { id: string }; secret: string };
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tokens/${token.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(del.statusCode).toBe(200);
    const { items, body } = await get('?type=token');
    expect(types(items)).toEqual(['token.revoked', 'token.created']);
    expect(items[1]).toMatchObject({
      project_id: a.id,
      actor: 'owner',
      summary: `API token "ctl" created (controller:${a.id})`,
      data: { id: token.id, name: 'ctl', scope: `controller:${a.id}` },
    });
    expect(JSON.stringify(body)).not.toContain(secret);
    // The project's own activity shows the audit entries too.
    expect(types((await get('?project=alpha')).items)).toEqual(['token.revoked', 'token.created']);
  });
});
