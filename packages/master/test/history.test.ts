// Entity history and undo (task 170, SPEC §17.18).
import type { HistoryActors, HistoryDiff, HistoryEntry, HistoryUndoResult, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { TaskService } from '../src/tasks/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let ctl: string;
let ctlActor: string;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  const created = tokens.create({ scope: `controller:${project.id}` });
  ctl = created.secret;
  ctlActor = `controller:${project.id}`;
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

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
async function call<T = Record<string, unknown>>(method: Method, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const history = async (key: string) =>
  (await call<{ items: HistoryEntry[] }>('GET', `/history?entity=task&id=${key}`)).body.items;

describe('history of a task', () => {
  it('three changes → versions 1..3 with actors; revert to 1 creates version 4 equal to version 1', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'v1', priority: 3 })).body;
    await call('PATCH', `/tasks/${t.key}`, { title: 'v2' }, ctl);
    await call('PATCH', `/tasks/${t.key}`, { priority: 0 });
    const items = await history(t.key);
    expect(items.map((h) => [h.version, h.op, h.actor])).toEqual([
      [3, 'update', 'owner'],
      [2, 'update', ctlActor],
      [1, 'create', 'owner'],
    ]);
    expect(items[0]?.event_seq).toBeGreaterThan(0);

    const diff = (await call<HistoryDiff>('GET', `/history/diff?entity=task&id=${t.key}&from=1&to=3`)).body;
    expect(diff.changes).toEqual([
      { field: 'title', from: 'v1', to: 'v2' },
      { field: 'priority', from: 3, to: 0 },
    ]);

    const reverted = await call<HistoryEntry>('POST', '/history/revert', { entity: 'task', id: t.key, version: 1 });
    expect(reverted.status).toBe(200);
    expect(reverted.body).toMatchObject({ version: 4, op: 'update', actor: 'owner' });
    const now = (await call<Task>('GET', `/tasks/${t.key}`)).body;
    expect(now).toMatchObject({ title: 'v1', priority: 3, version: 4 });
    const v1 = items[2]!.data as Record<string, unknown>;
    const strip = ({ version: _v, updated_at: _u, ...rest }: Record<string, unknown>) => rest;
    expect(strip(reverted.body.data)).toEqual(strip(v1));
    expect(mdb.repos.events.list({ type: 'task.updated' })[0]?.summary).toContain('reverted to version 1');
  });

  it('side-effect changes are versioned too and deleted tasks keep their history', async () => {
    const dep = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'dep' })).body;
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 't', depends_on: [dep.key] })).body;
    await call('DELETE', `/tasks/${dep.key}`);
    expect((await history(t.key)).map((h) => h.version)).toEqual([2, 1]);
    const gone = (await call<{ items: HistoryEntry[] }>('GET', `/history?entity=task&id=${dep.id}`)).body.items;
    expect(gone.map((h) => h.op)).toEqual(['delete', 'create']);
    const r = await call('POST', '/history/revert', { entity: 'task', id: dep.id, version: 1 });
    expect(r.status).toBe(409);
  });

  it('a project controller cannot read or revert another project', async () => {
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const t = mdb.repos.tasks.create({ project_id: other.id, title: 'x' });
    expect((await call('GET', `/history?entity=task&id=${t.key}`, undefined, ctl)).status).toBe(404);
    expect((await call('POST', '/history/revert', { entity: 'task', id: t.key, version: 1 }, ctl)).status).toBe(404);
    expect((await call('GET', '/history?entity=config&id=global', undefined, ctl)).status).toBe(404);
  });
});

describe('mark and permission of a restored task (VM-2267)', () => {
  const EXTERNAL = { title: 'Crash on start', description: 'Text of an issue.', untrusted: true, status: 'backlog' };
  const OWN = { description: 'My own words.', untrusted: false };
  const add = async (body: object) => (await call<Task>('POST', '/projects/sync-music/tasks', body)).body;
  const revert = (t: Task, version: number, bearer = owner) =>
    call('POST', '/history/revert', { entity: 'task', id: t.id, version }, bearer);
  const now = (t: Task) => mdb.repos.tasks.get(t.id)!;

  it('a revert restores the mark with the text, without an approval, and back', async () => {
    const t = await add(EXTERNAL);
    await call('PATCH', `/tasks/${t.key}`, OWN);
    expect((await revert(t, 1)).status).toBe(200);
    const marked = { description: EXTERNAL.description, untrusted: true, trust_approved_by: null, status: 'backlog' };
    expect(now(t)).toMatchObject(marked);
    expect((await revert(t, 2, ctl)).status).toBe(200);
    expect(now(t)).toMatchObject(OWN);
  });

  it('an undo by actor restores the mark with the text', async () => {
    const t = await add(EXTERNAL);
    await call('PATCH', `/tasks/${t.key}`, OWN, ctl);
    const range = { since: '2000-01-01T00:00:00.000Z', until: '2100-01-01T00:00:00.000Z' };
    const undone = await call('POST', '/history/undo', { actor: ctlActor, ...range, dry_run: false });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(now(t)).toMatchObject({ description: EXTERNAL.description, untrusted: true });
  });

  it('a revert from cancelled to the backlog approves nothing', async () => {
    const t = await add(EXTERNAL);
    await call('POST', `/tasks/${t.key}/cancel`, {});
    expect((await revert(t, 1)).status).toBe(200);
    expect(now(t)).toMatchObject({ status: 'backlog', untrusted: true, trust_approved_by: null });
  });

  it('a run puts the mark back on but never takes it off', async () => {
    const t = await add({ title: 'Mine' });
    const tasks = new TaskService({ db: mdb });
    const run = { kind: 'run', actor: 'run:X', runId: 'X', mode: 'dev' } as const;
    expect(tasks.restore(now(t), { untrusted: true }, run, 'reverted').untrusted).toBe(true);
    const kept = tasks.restore(now(t), { title: 'Old', untrusted: false }, run, 'reverted');
    expect(kept).toMatchObject({ title: 'Old', untrusted: true });
  });

  it('a revert takes back a permission to file tasks the version did not give', async () => {
    const t = await add({ title: 'Button', allow_tasks: false });
    await call('PATCH', `/tasks/${t.key}`, { priority: 0, allow_tasks: true });
    expect((await revert(t, 1)).status).toBe(200);
    expect(now(t).allow_tasks).toBe(false);
  });
});

describe('undo by actor and time range', () => {
  it('previews, then reverts only that actor’s changes; tasks it created are deleted', async () => {
    const mine = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'owner task' })).body;
    const since = new Date(Date.parse(mine.updated_at) + 500).toISOString();
    const shared = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'shared' })).body;
    // The controller edits two tasks and creates one.
    await call('PATCH', `/tasks/${mine.key}`, { title: 'hijacked' }, ctl);
    await call('PATCH', `/tasks/${mine.key}`, { priority: 0 }, ctl);
    await call('PATCH', `/tasks/${shared.key}`, { title: 'ctl edit' }, ctl);
    const created = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'spam' }, ctl)).body;
    // The owner changes `shared` afterwards: undo must not clobber that.
    await call('PATCH', `/tasks/${shared.key}`, { description: 'owner later' });

    const preview = await call<HistoryUndoResult>('POST', '/history/undo', { actor: ctlActor, since });
    expect(preview.status).toBe(200);
    expect(preview.body.dry_run).toBe(true);
    const plan = Object.fromEntries(preview.body.items.map((i) => [i.entity_id, i]));
    expect(plan[mine.id]).toMatchObject({ action: 'revert', to_version: 1, applied: false });
    expect(plan[shared.id]).toMatchObject({ action: 'skip', reason: 'changed by owner afterwards' });
    expect(plan[created.id]).toMatchObject({ action: 'delete', applied: false });
    expect((await call<Task>('GET', `/tasks/${mine.key}`)).body.title).toBe('hijacked');

    const done = await call<HistoryUndoResult>('POST', '/history/undo', { actor: ctlActor, since, dry_run: false });
    expect(done.body.items.filter((i) => i.applied)).toHaveLength(2);
    expect((await call<Task>('GET', `/tasks/${mine.key}`)).body).toMatchObject({ title: 'owner task', priority: 2 });
    expect((await call<Task>('GET', `/tasks/${shared.key}`)).body).toMatchObject({ title: 'ctl edit' });
    expect((await call('GET', `/tasks/${created.key}`)).status).toBe(404);
    // The undo itself is history, attributed to whoever ran it.
    expect((await history(mine.key))[0]).toMatchObject({ version: 4, actor: 'owner' });
  });

  it('a preview with until lists only what was changed in the range (VM-2846)', async () => {
    const early = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'early' })).body;
    const until = (await history(early.key))[0]!.at;
    // The next change gets a later millisecond.
    while (Date.now() <= Date.parse(until)) await Promise.resolve();
    const late = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'late' })).body;
    const ids = async (range: object) =>
      (
        await call<HistoryUndoResult>('POST', '/history/undo', {
          actor: 'owner',
          since: '2000-01-01T00:00:00.000Z',
          ...range,
        })
      ).body.items.map((i) => i.entity_id);
    expect(await ids({})).toEqual(expect.arrayContaining([early.id, late.id]));
    const ranged = await ids({ until });
    expect(ranged).toContain(early.id);
    expect(ranged).not.toContain(late.id);
  });

  // VM-2645: read from the versions, so other activity cannot push anyone off the list.
  it('lists everyone who changed something in a range, the latest first', async () => {
    const actors = async (q: string, bearer = owner) =>
      call<HistoryActors>('GET', `/history/actors?${q}`, undefined, bearer);
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'a' })).body;
    await call('PATCH', `/tasks/${t.key}`, { title: 'b' }, ctl);
    await call('PATCH', `/tasks/${t.key}`, { title: 'c' }, ctl);
    const all = await actors('since=2000-01-01T00:00:00.000Z');
    expect(all.status).toBe(200);
    expect(all.body.items.slice(0, 2)).toMatchObject([{ actor: ctlActor, changes: 2 }, { actor: 'owner' }]);
    expect(all.body.items[0]!.last_at).toBe((await history(t.key))[0]!.at);
    expect((await actors('since=2000-01-01T00:00:00.000Z&until=2000-01-02T00:00:00.000Z')).body.items).toEqual([]);
    expect((await actors('since=2999-01-01T00:00:00.000Z')).body.items).toEqual([]);
    // A project controller sees who changed its own project, nothing of another one.
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
    const names = async (bearer: string) =>
      (await actors('since=2000-01-01T00:00:00.000Z', bearer)).body.items.map((a) => a.actor);
    expect(await names(ctl)).toEqual(expect.arrayContaining([ctlActor, 'owner']));
    expect(await names(otherCtl)).not.toContain(ctlActor);
    expect(await names(otherCtl)).not.toContain('owner');
  });

  // VM-2074: every plan item names what it changes, also milestones and tasks deleted since.
  it('labels plan items by key and title, also deleted ones', async () => {
    const since = '2000-01-01T00:00:00.000Z'; // the app's clock is fake: everything the owner did in this test
    const m = (await call<{ id: string; key: string }>('POST', '/projects/sync-music/milestones', { title: 'Hunt v2' }))
      .body;
    const gone = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'temp task' })).body;
    expect((await call('DELETE', `/tasks/${gone.key}`)).status).toBeLessThan(300);
    const preview = await call<HistoryUndoResult>('POST', '/history/undo', { actor: 'owner', since });
    const plan = Object.fromEntries(preview.body.items.map((i) => [i.entity_id, i]));
    expect(plan[m.id]).toMatchObject({ entity: 'milestone', action: 'delete', label: `${m.key} · Hunt v2` });
    expect(plan[gone.id]).toMatchObject({ action: 'skip', reason: 'deleted', label: `${gone.key} · temp task` });
  });

  describe('applying the plan of a preview (VM-2543)', () => {
    const since = '2000-01-01T00:00:00.000Z';
    const post = (path: string, body: object) => call<Task>('POST', path, body, ctl).then((r) => r.body);
    const undo = (extra: object = {}) =>
      call<HistoryUndoResult>('POST', '/history/undo', { actor: ctlActor, since, ...extra });
    let edited: Task;
    beforeEach(async () => {
      edited = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'original' })).body;
      await call('PATCH', `/tasks/${edited.key}`, { title: 'first edit' }, ctl);
    });

    it('leaves out what the actor did after the preview', async () => {
      const { plan, items } = (await undo()).body;
      const later = await post('/projects/sync-music/tasks', { title: 'after the preview' });
      const done = await undo({ plan, dry_run: false });
      expect(done.status).toBe(200);
      expect(done.body.items).toEqual(items.map((i) => ({ ...i, applied: true })));
      expect((await call<Task>('GET', `/tasks/${edited.key}`)).body.title).toBe('original');
      expect((await call<Task>('GET', `/tasks/${later.key}`)).body.title).toBe('after the preview');
    });

    it.each(['the actor', 'someone else'])('undoes nothing when %s changed a previewed task since', async (by) => {
      const created = await post('/projects/sync-music/tasks', { title: 'spam' });
      const { plan } = (await undo()).body;
      await call('PATCH', `/tasks/${edited.key}`, { title: 'second edit' }, by === 'the actor' ? ctl : owner);
      const refused = await call('POST', '/history/undo', { actor: ctlActor, since, plan, dry_run: false });
      expect(refused).toMatchObject({
        status: 409,
        body: { error: { code: 'conflict', details: { reason: 'plan_changed' } } },
      });
      expect((await call<Task>('GET', `/tasks/${edited.key}`)).body.title).toBe('second edit');
      expect((await call('GET', `/tasks/${created.key}`)).status).toBe(200);
      const next = (await undo()).body;
      expect(next.plan).not.toBe(plan);
      expect((await undo({ plan: next.plan, dry_run: false })).status).toBe(200);
      expect((await call('GET', `/tasks/${created.key}`)).status).toBe(404);
    });
  });

  it('undo needs the owner or a global controller', async () => {
    const r = await call('POST', '/history/undo', { actor: 'owner', since: '2026-01-01T00:00:00.000Z' }, ctl);
    expect(r.status).toBe(403);
  });
});

describe('other entities', () => {
  it('project settings and milestones are versioned; config versions are recorded', async () => {
    await call('PATCH', '/projects/sync-music', { description: 'new' });
    const p = (await call<{ items: HistoryEntry[] }>('GET', '/history?entity=project&id=sync-music')).body.items;
    expect(p.map((h) => [h.version, h.op])).toEqual([
      [2, 'update'],
      [1, 'create'],
    ]);
    const m = mdb.repos.milestones.create({ project_id: project.id, title: 'M' });
    mdb.repos.milestones.update(m.id, { status: 'done' });
    const mh = (await call<{ items: HistoryEntry[] }>('GET', `/history?entity=milestone&id=${m.id}`)).body.items;
    expect(mh.map((h) => h.version)).toEqual([2, 1]);
    mdb.repos.config.put({ budget: { daily_usd: 1 } });
    mdb.repos.config.put({ budget: { daily_usd: 2 } });
    await call('POST', '/history/revert', { entity: 'config', id: 'global', version: 1 });
    expect(mdb.repos.config.get()).toMatchObject({ data: { budget: { daily_usd: 1 } }, version: 3 });
  });
});

describe('revert and the task status machine (task 189)', () => {
  // Bug 189 (fixed): revert used to restore the stored row including status, bypassing the state actions and their side effects
  // (inbox items, timestamps), and ignores If-Match.
  const revert = (id: string, version: number, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/history/revert',
      headers: { authorization: `Bearer ${owner}`, ...headers },
      payload: { entity: 'task', id, version },
    });

  it('reverting a done task to an older version does not put it back in_progress without a run', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'flow' })).body;
    for (const a of ['start', 'review', 'verify']) {
      expect((await call('POST', `/tasks/${t.key}/${a}`)).status).toBe(200);
    }
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.status).toBe('done'); // owner verify → done
    await revert(t.id, 2); // version 2 = in_progress
    const now = (await call<Task>('GET', `/tasks/${t.key}`)).body;
    expect(now.status).not.toBe('in_progress');
  });

  it('reverting a blocked task to a ready version resolves its blocked inbox item', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'blk' })).body;
    expect((await call('POST', `/tasks/${t.key}/block`, { note: 'need input' })).status).toBe(200);
    expect(mdb.repos.inbox.list({ status: 'open' })).toHaveLength(1);
    await revert(t.id, 1);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.status).toBe('ready');
    expect(mdb.repos.inbox.list({ status: 'open' })).toHaveLength(0);
  });

  it('reverting a ready task to a blocked version blocks it through the state action (inbox item, content kept)', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'x' })).body;
    expect((await call('POST', `/tasks/${t.key}/block`, { note: 'wait' })).status).toBe(200); // v2 blocked
    expect((await call('POST', `/tasks/${t.key}/reopen`)).status).toBe(200); // v3 ready
    await call('PATCH', `/tasks/${t.key}`, { title: 'y' }); // v4
    expect(mdb.repos.inbox.list({ status: 'open' })).toHaveLength(0);
    expect((await revert(t.id, 2)).statusCode).toBe(200);
    const now = (await call<Task>('GET', `/tasks/${t.key}`)).body;
    expect(now.status).toBe('blocked');
    expect(now.title).toBe('x');
    const open = mdb.repos.inbox.list({ status: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]?.task_ids).toEqual([t.id]);
  });

  it('revert honours If-Match (stale → 409 version_conflict)', async () => {
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'a' })).body;
    await call('PATCH', `/tasks/${t.key}`, { title: 'b' });
    await call('PATCH', `/tasks/${t.key}`, { title: 'c' });
    const res = await revert(t.id, 1, { 'if-match': '"1"' });
    expect(res.statusCode).toBe(409);
    expect((await call<Task>('GET', `/tasks/${t.key}`)).body.title).toBe('c');
  });
});

describe('undo my last change, duplicates and no browser check (VM-2826)', () => {
  type Preview = { version: number; changes: { field: string; from: unknown; to: unknown }[]; kept: string[] };
  type Refused = { error: { details: Record<string, unknown> } };
  const create = async (title: string, more: object = {}) =>
    (await call<Task>('POST', '/projects/sync-music/tasks', { title, ...more })).body;
  const load = async (t: Task) => (await call<Task>('GET', `/tasks/${t.key}`)).body;

  it('a cancelled duplicate keeps the task it doubles; undo and reopen drop the link', async () => {
    const original = await create('the original');
    const t = await create('the double', { status: 'backlog' });
    const cancelled = await call<Task>('POST', `/tasks/${t.key}/cancel`, { duplicate_of: original.key });
    expect(cancelled.body).toMatchObject({ status: 'cancelled', duplicate_of: original.id });

    const preview = (await call<Preview>('GET', `/tasks/${t.key}/revert`)).body;
    expect(preview.version).toBe(cancelled.body.version);
    expect(preview.kept).toEqual([]);
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        { field: 'status', from: 'cancelled', to: 'backlog' },
        { field: 'duplicate_of', from: original.id, to: null },
      ]),
    );
    expect((await call('POST', `/tasks/${t.key}/revert`)).status).toBe(200);
    expect(await load(t)).toMatchObject({ status: 'backlog', duplicate_of: null });

    await call('POST', `/tasks/${t.key}/cancel`, { duplicate_of: original.key, note: 'same thing' }, ctl);
    expect((await load(t)).duplicate_of).toBe(original.id);
    await call('POST', `/tasks/${t.key}/reopen`, {});
    expect(await load(t)).toMatchObject({ status: 'ready', duplicate_of: null });

    await call('POST', `/tasks/${t.key}/cancel`, { duplicate_of: original.key });
    expect((await call('DELETE', `/tasks/${original.key}`)).status).toBe(200);
    expect(await load(t)).toMatchObject({ status: 'cancelled', duplicate_of: null });
  });

  it('refuses itself, an unknown task and a cancelled one as the original', async () => {
    const t = await create('double');
    const gone = await create('gone');
    await call('POST', `/tasks/${gone.key}/cancel`, {});
    for (const duplicate_of of [t.key, 'SM-999', gone.key]) {
      const r = await call<Refused>('POST', `/tasks/${t.key}/cancel`, { duplicate_of });
      expect(r.status).toBe(400);
      expect(r.body.error.details).toMatchObject({ field: 'duplicate_of' });
    }
    expect((await load(t)).status).toBe('ready');
  });

  it('previews an edit, undoes only the previewed version, and names who wrote since', async () => {
    const t = await create('v1', { type: 'research' });
    await call('PATCH', `/tasks/${t.key}`, { title: 'v2', allow_tasks: true, size: 'L', paths: ['docs/**'] });
    const preview = (await call<Preview>('GET', `/tasks/${t.key}/revert`)).body;
    expect(preview.changes.map((c) => c.field).sort()).toEqual(['allow_tasks', 'paths', 'size', 'title']);

    const undo = (version: number) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${t.key}/revert`,
        headers: { authorization: `Bearer ${owner}`, 'if-match': `"${version}"` },
      });
    expect((await undo(preview.version - 1)).statusCode).toBe(409);
    expect((await load(t)).title).toBe('v2');
    expect((await undo(preview.version)).statusCode).toBe(200);
    expect(await load(t)).toMatchObject({ title: 'v1', allow_tasks: false, size: 'M', paths: [] });

    await call('PATCH', `/tasks/${t.key}`, { title: 'by the controller' }, ctl);
    const since = await call<Refused>('GET', `/tasks/${t.key}/revert`);
    expect(since.status).toBe(409);
    expect(since.body.error.details).toMatchObject({ reason: 'changed_since', actor: ctlActor });
  });

  it('an owner who verifies without a browser check gives a reason, kept in the history', async () => {
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'ui', status: 'review', created_by: 'owner' });
    expect((await call('POST', `/tasks/${t.key}/verify`, { no_browser: true })).status).toBe(400);
    const ok = await call<Task>('POST', `/tasks/${t.key}/verify`, { no_browser: true, note: 'text only' });
    expect(ok.body.status).toBe('done');
    const event = mdb.repos.events.list({ limit: 50 }).find((e) => e.type === 'task.updated' && e.task_id === t.id);
    expect(event?.summary).toContain('no browser check: text only');
  });
});
