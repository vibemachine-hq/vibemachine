// A history revert, `task revert` or undo of a task follows the rules of an edit (VM-2247): a link that would close a
// loop is left out, and the milestone and parents a task leaves or joins are brought up to date (SPEC §17.18).
import type { HistoryUndoResult, Milestone, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let tokens: TokenService;
let project: Project;
beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SH' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: object,
  token = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const task = async (title: string, extra: object = {}) =>
  (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, ...extra })).body;
const row = (id: string) => db.repos.tasks.get(id)!;

describe('task reverts and links (VM-2247)', () => {
  it('a revert does not make two tasks depend on each other', async () => {
    const a = await task('Schema');
    const b = await task('Screen', { depends_on: [a.key] }); // version 1: Screen waits for Schema
    expect((await call('PATCH', `/tasks/${b.key}`, { depends_on: [] })).status).toBe(200); // version 2
    expect((await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] })).status).toBe(200); // the order was turned
    // Control: the same edit by PATCH is refused.
    const patched = await call<{ error: { message: string } }>('PATCH', `/tasks/${b.key}`, { depends_on: [a.key] });
    expect(patched.status).toBe(400);
    expect(patched.body.error.message).toMatch(/cycle/);

    await call('POST', '/history/revert', { entity: 'task', id: b.id, version: 1 });
    const cycle = row(a.id).depends_on.includes(b.id) && row(b.id).depends_on.includes(a.id);
    expect(cycle, `${a.key} → ${row(a.id).depends_on.length} dep, ${b.key} → ${row(b.id).depends_on.length} dep`).toBe(
      false,
    );
  });

  it('undo of a controller edit does not make two tasks depend on each other', async () => {
    const a = await task('Schema');
    const b = await task('Screen', { depends_on: [a.key] });
    const controller = tokens.create({ scope: 'controller:global' }).secret;
    const cut = await call<Task>('PATCH', `/tasks/${b.key}`, { depends_on: [] }, controller);
    expect(cut.status, JSON.stringify(cut.body)).toBe(200);
    expect((await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] })).status).toBe(200); // by the owner
    const undone = await call<HistoryUndoResult>('POST', '/history/undo', {
      actor: 'controller:global',
      since: cut.body.updated_at,
      dry_run: false,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    const cycle = row(a.id).depends_on.includes(b.id) && row(b.id).depends_on.includes(a.id);
    expect(cycle, JSON.stringify(undone.body.items)).toBe(false);
  });

  it('a revert does not make two tasks parents of each other', async () => {
    const a = await task('Epic');
    const b = await task('Part', { parent_id: a.key });
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: null })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${a.key}`, { parent_id: b.key })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: a.key })).status).toBe(400); // control
    await call('POST', '/history/revert', { entity: 'task', id: b.id, version: 1 });
    expect(row(a.id).parent_id === b.id && row(b.id).parent_id === a.id).toBe(false);
  });

  it('after such a revert a third task can get one of the two as its parent', async () => {
    // All of it with the ordinary commands of a project's controller: `vibem task set`, `vibem task revert`.
    const agent = tokens.create({ scope: `controller:${project.id}` }).secret;
    const a = await task('Epic');
    const b = await task('Part', { parent_id: a.key });
    const c = await task('Another part');
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: null }, agent)).status).toBe(200);
    expect((await call('PATCH', `/tasks/${a.key}`, { parent_id: b.key }, agent)).status).toBe(200);
    await call('POST', `/tasks/${b.key}/revert`, {}, agent); // takes back its own last write on Part
    // The check of a parent reads each task above it once.
    const tasks = db.repos.tasks;
    const get = tasks.get.bind(tasks);
    let reads = 0;
    tasks.get = (id: string) => {
      if (++reads > 5000) throw new Error('too many reads');
      return get(id);
    };
    const moved = await call('PATCH', `/tasks/${c.key}`, { parent_id: a.key }, agent);
    expect({ status: moved.status, many: reads > 5000 }, JSON.stringify(moved.body).slice(0, 300)).toEqual({
      status: 200,
      many: false,
    });
  });

  // The same direct write also leaves out what an ordinary edit does after a task has moved.
  for (const way of ['an ordinary edit (control)', 'a revert'] as const) {
    it(`a milestone with an open task again is no longer done, after ${way}`, async () => {
      const add = async (title: string) =>
        (await call<Milestone>('POST', `/projects/${project.slug}/milestones`, { title })).body;
      const [one, two] = [await add('One'), await add('Two')];
      const status = () => db.repos.milestones.get(one.id)!.status;
      const finished = await task('Finished part', { milestone_id: one.id });
      const part = await task('Open part', { milestone_id: one.id });
      const done = await call('PATCH', `/tasks/${finished.key}`, { status: 'done', reason: 'checked by hand' });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect((await call('PATCH', `/tasks/${part.key}`, { milestone_id: two.id })).status).toBe(200);
      const check = await call('POST', `/projects/${project.slug}/milestones/${one.id}/check`, { passed: true });
      expect(check.status, JSON.stringify(check.body)).toBeLessThan(300);
      expect(status()).toBe('done'); // no open task left and its acceptance was checked
      const back =
        way === 'a revert'
          ? await call('POST', '/history/revert', { entity: 'task', id: part.id, version: 1 })
          : await call('PATCH', `/tasks/${part.key}`, { milestone_id: one.id });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(row(part.id).milestone_id).toBe(one.id);
      expect(status()).toBe('open');
    });
  }

  it('the summary names a link that was left out, and the other links come back', async () => {
    const a = await task('Schema');
    const other = await task('Texts');
    const b = await task('Screen', { depends_on: [a.key, other.key] });
    await call('PATCH', `/tasks/${b.key}`, { depends_on: [] });
    await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] });
    expect((await call('POST', '/history/revert', { entity: 'task', id: b.id, version: 1 })).status).toBe(200);
    expect(row(b.id).depends_on).toEqual([other.id]);
    const last = db.repos.events.list({ type: 'task.updated', order: 'asc' }).at(-1)!;
    expect(last.summary).toContain(`left out, it would form a cycle: dependency ${a.key}`);
  });

  it('a revert under a parent leaves out a dependency that waits for that parent (VM-2305)', async () => {
    const parent = await task('Import');
    const base = await task('Schema');
    const part = await task('Parser', { parent_id: parent.key, depends_on: [base.key] });
    await call('PATCH', `/tasks/${part.key}`, { parent_id: null, depends_on: [] });
    expect((await call('PATCH', `/tasks/${base.key}`, { depends_on: [parent.key] })).status).toBe(200);
    expect((await call('POST', '/history/revert', { entity: 'task', id: part.id, version: 1 })).status).toBe(200);
    expect(row(part.id)).toMatchObject({ parent_id: parent.id, depends_on: [] });
  });

  it('an undo of a turned link restores it whatever the order of the tasks', async () => {
    const controller = tokens.create({ scope: 'controller:global' }).secret;
    const a = await task('Epic');
    const b = await task('Part', { parent_id: a.key, depends_on: [] });
    const c = await task('Schema');
    const d = await task('Screen', { depends_on: [c.key] });
    const edit = async (key: string, patch: object) =>
      expect((await call('PATCH', `/tasks/${key}`, patch, controller)).status).toBe(200);
    // Both links are turned round by the actor who is undone; the first edited task comes first in the undo.
    await edit(b.key, { parent_id: null });
    await edit(a.key, { parent_id: b.key });
    await edit(d.key, { depends_on: [] });
    await edit(c.key, { depends_on: [d.key] });
    const undone = await call<HistoryUndoResult>('POST', '/history/undo', {
      actor: 'controller:global',
      since: '2000-01-01T00:00:00.000Z',
      dry_run: false,
    });
    expect(undone.body.items.map((i) => i.action)).toEqual(['revert', 'revert', 'revert', 'revert']);
    expect([row(a.id).parent_id, row(b.id).parent_id]).toEqual([null, a.id]);
    expect([row(c.id).depends_on, row(d.id).depends_on]).toEqual([[], [c.id]]);
  });

  it('a revert that takes the last open subtask away completes the parent', async () => {
    const parent = await task('Epic');
    const done = await task('Finished part', { parent_id: parent.key });
    const moved = await task('Moved here');
    await call('PATCH', `/tasks/${moved.key}`, { parent_id: parent.key });
    await call('PATCH', `/tasks/${done.key}`, { status: 'done', reason: 'checked by hand' });
    expect(row(parent.id).status).toBe('ready');
    expect((await call('POST', '/history/revert', { entity: 'task', id: moved.id, version: 1 })).status).toBe(200);
    expect(row(moved.id).parent_id).toBeNull();
    expect(row(parent.id).status).toBe('done');
  });

  it('parents that already form a loop in the stored data do not stop an edit', async () => {
    const [a, b, c] = [await task('A'), await task('B'), await task('C')];
    db.repos.tasks.update(a.id, { parent_id: b.id });
    db.repos.tasks.update(b.id, { parent_id: a.id });
    expect((await call('PATCH', `/tasks/${c.key}`, { parent_id: a.key })).status).toBe(200);
    expect((await call('PATCH', `/tasks/${b.key}`, { parent_id: null })).status).toBe(200); // the way out
  });
});
