// The 'Needs me' queue (task VM-1752): `GET /needs-me` lists every open owner action across projects — inbox items
// that wait for the owner and pending chat requests the owner answers — most blocking first, with what each blocks and
// the recommended answer; accept-all (POST /inbox/bulk accept_recommended with the accepted ids) never takes gated
// approvals, owner checks or chat requests.
import type { InboxBulkResult, NeedsMeList, Project, Run, Task } from '@vibem/shared';
import { acceptAllIds } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
let shop: Project;
let blog: Project;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

let n = 0;
beforeEach(() => {
  // A fresh pair of projects per test; items of earlier tests are resolved so each test sees only its own.
  for (const i of mdb.repos.inbox.list({ status: 'open' }))
    mdb.repos.inbox.update(i.id, { status: 'resolved' } as never);
  for (const r of mdb.repos.chatRequests.listPending('plan')) {
    mdb.repos.chatRequests.resolve(r.id, {
      state: 'cancelled',
      answer: null,
      summary: 'x',
      resolved_by: 'system',
      delivered_to: null,
    });
  }
  n++;
  shop = mdb.repos.projects.create({ slug: `shop-${n}`, name: 'Shop' });
  blog = mdb.repos.projects.create({ slug: `blog-${n}`, name: 'Blog' });
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const list = async () => {
  const res = await call<NeedsMeList>('GET', '/needs-me');
  expect(res.status).toBe(200);
  return res.body;
};

const YES_NO = [
  { key: 'a', label: 'Yes' },
  { key: 'b', label: 'No' },
];
const create = (input: Parameters<MasterDatabase['repos']['inbox']['create']>[0]) => mdb.repos.inbox.create(input);

function run(project: Project, mode: string, status = 'running'): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

describe('GET /needs-me (VM-1752)', () => {
  it('lists inbox items and chat requests of every project with what each blocks, most blocking first', async () => {
    const task = mdb.repos.tasks.create({ project_id: shop.id, title: 'Tasks API' } as never) as Task;
    const dev = run(shop, 'dev');
    const question = create({
      project_id: shop.id,
      type: 'question',
      title: 'Which DB?',
      options: YES_NO,
      default_option: 'a',
      task_ids: [task.id],
      run_id: dev.id,
    });
    const blocking = create({
      project_id: blog.id,
      type: 'decision',
      title: 'Ship it?',
      options: YES_NO,
      recommended_option: 'a',
      blocking: true,
      urgency: 'urgent',
    });
    const check = create({
      project_id: shop.id,
      type: 'owner_task',
      title: 'Check it on the phone',
      options: [
        { key: 'done', label: 'Done' },
        { key: 'failed', label: 'Failed' },
      ],
      default_option: 'done',
    });
    const health = create({ project_id: shop.id, type: 'health', title: 'No node can run it', dedup_key: `p:${n}` });
    // Not owner actions: a notice, a stale question, an answered one.
    create({ project_id: shop.id, type: 'notice', title: 'FYI', options: [{ key: 'ok', label: 'OK' }] });
    const old = create({ project_id: shop.id, type: 'question', title: 'Old', options: YES_NO });
    mdb.repos.inbox.update(old.id, { stale_reason: 'its task is done', stale_at: new Date().toISOString() } as never);
    const chat = run(blog, 'controller');
    const plan = mdb.repos.chatRequests.create({
      project_id: blog.id,
      run_id: chat.id,
      kind: 'plan',
      spec: { title: 'Plan the release', items: [] },
      created_by: `controller:${blog.id}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    mdb.repos.chatRequests.create({
      project_id: blog.id,
      run_id: chat.id,
      kind: 'progress',
      spec: { ref: { type: 'run', id: dev.id } },
      created_by: `controller:${blog.id}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const body = await list();
    expect(body.count).toBe(5);
    // Blocking first: the blocking decision, then the question whose dev run waits; the rest newest first.
    expect(body.items[0]!.id).toBe(blocking.id);
    expect(body.items[1]!.id).toBe(question.id);
    expect(body.items.slice(2).map((i) => i.id)).toEqual([plan.id, health.id, check.id]);

    const q = body.items[1]!;
    expect(q.project).toMatchObject({ slug: shop.slug, name: 'Shop', internal: false });
    expect(q.blocks.map((b) => [b.type, b.label])).toEqual([
      ['task', `${task.key} Tasks API`],
      ['run', 'dev run'],
    ]);
    expect(q.recommended).toEqual({ key: 'a', label: 'Yes' });
    expect(q.accept).toBe(true);
    expect(body.items[0]!.recommended).toEqual({ key: 'a', label: 'Yes' });

    const p = body.items.find((i) => i.id === plan.id)!;
    expect(p).toMatchObject({ source: 'chat_request', kind: 'chat:plan', title: 'Plan the release', accept: false });
    expect(p.blocks).toEqual([
      { type: 'session', id: chat.id, label: 'Controller chat', status: 'running', mode: 'controller' },
    ]);
    expect(p.request?.id).toBe(plan.id);

    expect(body.items.find((i) => i.id === health.id)!.blocks).toEqual([
      { type: 'project', id: shop.id, label: 'work of Shop', status: null, mode: null },
    ]);
    const c = body.items.find((i) => i.id === check.id)!;
    expect(c).toMatchObject({
      kind: 'owner_task',
      accept: false,
      accept_skip: 'owner checks are never accepted in bulk',
    });
    expect(body.acceptable).toBe(2);
  });

  it('accept-all answers only the safe kinds: never gated approvals, owner checks or chat requests', async () => {
    const q = create({ project_id: shop.id, type: 'question', title: 'Q', options: YES_NO, default_option: 'a' });
    const assumption = create({
      project_id: blog.id,
      type: 'assumption',
      title: 'Used WAL',
      options: [
        { key: 'ok', label: 'OK' },
        { key: 'change', label: 'Change' },
      ],
      default_option: 'ok',
      urgency: 'low',
    });
    const approval = create({
      project_id: shop.id,
      type: 'approval',
      title: 'Deploy?',
      gate: 'deploy',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      default_option: 'approve',
    });
    const check = create({
      project_id: shop.id,
      type: 'owner_task',
      title: 'Check',
      options: [
        { key: 'done', label: 'Done' },
        { key: 'failed', label: 'Failed' },
      ],
      default_option: 'done',
    });
    const chat = run(shop, 'controller');
    mdb.repos.chatRequests.create({
      project_id: shop.id,
      run_id: chat.id,
      kind: 'plan',
      spec: { title: 'P', items: [] },
      created_by: 'controller',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const before = await list();
    expect(before.count).toBe(5);
    const ids = acceptAllIds(before.items);
    expect(ids.sort()).toEqual([q.id, assumption.id].sort());
    expect(before.items.find((i) => i.id === approval.id)?.accept).toBe(false);
    expect(before.items.find((i) => i.id === check.id)?.accept).toBe(false);

    // Even sent along, the server refuses the protected ones.
    const res = await call<InboxBulkResult>('POST', '/inbox/bulk', {
      action: 'accept_recommended',
      ids: [...ids, approval.id, check.id],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ applied: 2, skipped: 2 });

    const after = await list();
    expect(after.items.map((i) => i.kind).sort()).toEqual(['approval', 'chat:plan', 'owner_task']);
    expect(after.acceptable).toBe(0);
  });

  it('is owner-only', async () => {
    const controller = tokens.create({ scope: 'controller:global' }).secret;
    expect((await call('GET', '/needs-me', undefined, controller)).status).toBe(403);
  });
});
