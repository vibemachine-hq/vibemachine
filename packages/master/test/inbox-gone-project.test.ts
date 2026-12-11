/**
 * Task VM-677: archiving or trashing a project closes its open inbox items (and global health items it caused) with a
 * system note; items of a project that is archived, in the trash or gone stay answerable/resolvable/mutable by the
 * owner (no 404/409); the start sweep closes items left open by projects removed before the fix; after a restore the
 * project's new items work normally.
 */
import type { InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let projectNumber = 0;

beforeAll(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  await app.ready();
});
afterEach(() => {
  for (const item of mdb.repos.inbox.list()) mdb.repos.inbox.delete(item.id);
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

async function call<T = InboxItem>(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

async function project(name: string): Promise<Project> {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${++projectNumber}`;
  return mdb.repos.projects.create({ slug, name });
}

/** A question (blocking a task), an owner check and a health item of the project, plus a global health item of it. */
async function items(p: Project) {
  const task = (await call<Task>('POST', `/projects/${p.slug}/tasks`, { title: 'work' })).body;
  const question = await call('POST', '/inbox', {
    project_id: p.id,
    type: 'question',
    title: 'Which way?',
    options: [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ],
    blocking: true,
    task_ids: [task.key],
  });
  expect(question.status).toBe(201);
  const check = mdb.repos.inbox.create({
    project_id: p.id,
    type: 'owner_task',
    title: 'Check it on the phone',
    options: [
      { key: 'done', label: 'Done' },
      { key: 'failed', label: 'Failed' },
    ],
    task_ids: [task.id],
  });
  const health = mdb.repos.inbox.create({
    project_id: p.id,
    type: 'health',
    title: 'Repo mirror failing',
    dedup_key: `mirror:${p.id}`,
  });
  const caused = mdb.repos.inbox.create({
    project_id: null,
    type: 'health',
    title: 'Cannot place the project',
    dedup_key: `placement:${p.id}`,
  });
  const unrelated = mdb.repos.inbox.create({
    project_id: null,
    type: 'health',
    title: 'Disk almost full',
    dedup_key: 'doctor:disk@n1',
  });
  return { task, ids: [question.body.id, check.id, health.id, caused.id], unrelated: unrelated.id };
}

const status = (id: string) => mdb.repos.inbox.get(id)?.status;

describe('VM-677: inbox items of archived or deleted projects', () => {
  it('trashing a project resolves its open items and the health items it caused, with a note', async () => {
    const p = await project('Shop');
    const { ids, unrelated } = await items(p);
    const other = await project('Other');
    const keep = mdb.repos.inbox.create({ project_id: other.id, type: 'question', title: 'Other project' });

    expect((await call('DELETE', `/projects/${p.slug}`, { confirm: p.slug })).status).toBe(200);

    for (const id of ids) {
      const item = mdb.repos.inbox.get(id)!;
      expect(item.status).toBe('resolved');
      expect(item.thread.at(-1)?.text).toBe('Closed: project Shop was deleted.');
    }
    expect(status(unrelated)).toBe('open');
    expect(status(keep.id)).toBe('open');
    const open = await call<{ items: InboxItem[] }>('GET', '/inbox?status=open');
    expect(open.body.items.map((i) => i.id).sort()).toEqual([keep.id, unrelated].sort());
  });

  it('archiving resolves the items; after a resume the project gets new items that work normally', async () => {
    const p = await project('Shop');
    const { ids, task } = await items(p);
    expect((await call('POST', `/projects/${p.slug}/archive`)).status).toBe(200);
    for (const id of ids) {
      expect(status(id)).toBe('resolved');
      expect(mdb.repos.inbox.get(id)?.thread.at(-1)?.text).toBe('Closed: project Shop was archived.');
    }
    expect((await call('POST', `/projects/${p.slug}/resume`)).status).toBe(200);

    await call('POST', `/tasks/${task.key}/start`);
    const q = await call('POST', '/inbox', {
      project_id: p.id,
      type: 'question',
      title: 'Again?',
      options: [{ key: 'y', label: 'Yes' }],
      blocking: true,
      task_ids: [task.key],
    });
    expect(q.status).toBe(201);
    expect((await call<Task>('GET', `/tasks/${task.key}`)).body.status).toBe('blocked');
    const answered = await call('POST', `/inbox/${q.body.id}/answer`, { option: 'y' });
    expect(answered.status).toBe(200);
    expect(answered.body.status).toBe('answered');
    expect((await call<Task>('GET', `/tasks/${task.key}`)).body.status).not.toBe('blocked');
  });

  it('every owner action works on items of a project in the trash (left open before the fix)', async () => {
    const p = await project('Shop');
    // Trashed before VM-677: the items stayed open.
    mdb.repos.projects.update(p.id, { status: 'deleted' });
    const q = mdb.repos.inbox.create({
      project_id: p.id,
      type: 'question',
      title: 'Q',
      options: [{ key: 'a', label: 'A' }],
      default_option: 'a',
    });
    const r = mdb.repos.inbox.create({ project_id: p.id, type: 'question', title: 'R' });
    const h = mdb.repos.inbox.create({ project_id: p.id, type: 'health', title: 'H', dedup_key: `x:${p.id}` });
    const d = mdb.repos.inbox.create({ project_id: p.id, type: 'question', title: 'D' });

    const got = await call('GET', `/inbox/${q.id}`);
    expect(got.status).toBe(200);
    const msg = await call('POST', `/inbox/${q.id}/messages`, { text: 'note' });
    expect(msg.status).toBe(200);
    const answered = await call('POST', `/inbox/${q.id}/answer`, { option: 'a', text: 'other way' });
    expect(answered.status).toBe(200);
    expect(answered.body.status).toBe('resolved');
    expect(answered.body.answer?.text).toBe('other way');
    // No follow-up task in a frozen project.
    expect(mdb.repos.tasks.list(p.id).length).toBe(0);

    expect((await call('POST', `/inbox/${r.id}/resolve`)).body.status).toBe('resolved');
    expect((await call('POST', `/inbox/${h.id}/mute`, { minutes: 60 })).status).toBe(200);
    expect(status(h.id)).toBe('resolved');
    const ack = mdb.repos.inbox.create({ project_id: p.id, type: 'health', title: 'G', dedup_key: `y:${p.id}` });
    expect((await call('POST', `/inbox/${ack.id}/acknowledge`)).status).toBe(200);
    expect(status(ack.id)).toBe('resolved');
    const disc = await call('POST', `/inbox/${d.id}/discuss`);
    // Routed to the global controller (no project controller in the trash); the test master has no node to run it.
    expect(JSON.stringify(disc.body)).not.toContain('project_deleted');
    expect(JSON.stringify(disc.body)).toContain('no_placement');
  });

  it('an orphan item (project row gone) is resolved through the API and by the start sweep', async () => {
    const p = await project('Gone');
    const a = mdb.repos.inbox.create({ project_id: p.id, type: 'question', title: 'A' });
    const b = mdb.repos.inbox.create({
      project_id: p.id,
      type: 'question',
      title: 'B',
      options: [{ key: 'k', label: 'K' }],
    });
    const c = mdb.repos.inbox.create({ project_id: p.id, type: 'health', title: 'C' });
    // Rows left behind by a delete without the cascade (foreign keys off at the time).
    mdb.sqlite.pragma('foreign_keys = OFF');
    mdb.sqlite.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
    mdb.sqlite.pragma('foreign_keys = ON');
    expect(mdb.repos.projects.get(p.id)).toBeUndefined();

    expect((await call('POST', `/inbox/${a.id}/resolve`)).body.status).toBe('resolved');
    const ans = await call('POST', `/inbox/${b.id}/answer`, { option: 'k' });
    expect(ans.status).toBe(200);
    expect(ans.body.status).toBe('resolved');

    const inbox = app.inbox!;
    expect(inbox.sweepGoneProjects()).toBe(1);
    expect(status(c.id)).toBe('resolved');
    expect(mdb.repos.inbox.get(c.id)?.thread.at(-1)?.text).toBe(`Closed: project ${p.id} was deleted.`);
  });

  it('the start sweep closes open items of projects archived or trashed before the fix', async () => {
    const live = await project('Live');
    const arch = await project('Old');
    const trash = await project('Bin');
    mdb.repos.projects.update(arch.id, { status: 'archived' });
    mdb.repos.projects.update(trash.id, { status: 'deleted' });
    const l = mdb.repos.inbox.create({ project_id: live.id, type: 'question', title: 'L' });
    const o = mdb.repos.inbox.create({ project_id: arch.id, type: 'question', title: 'O' });
    const t = mdb.repos.inbox.create({ project_id: trash.id, type: 'health', title: 'T' });
    expect(app.inbox!.sweepGoneProjects()).toBe(2);
    expect(status(l.id)).toBe('open');
    expect(status(o.id)).toBe('resolved');
    expect(mdb.repos.inbox.get(t.id)?.thread.at(-1)?.text).toBe('Closed: project Bin was deleted.');
  });
});
