import type { ActivityEvent, InboxItem, Project, Task, TaskBulkResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { RunService } from '../runs/service.js';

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
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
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
const add = async (payload: object, bearer = owner, slug = 'sync-music') => {
  const r = await call<Task>('POST', `/projects/${slug}/tasks`, payload, bearer);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const act = (key: string, action: string, bearer = owner, note?: string) =>
  call<Task & { error?: { code: string } }>('POST', `/tasks/${key}/${action}`, note ? { note } : {}, bearer);
function runToken(mode: 'dev' | 'test' | 'merge', projectId = project.id, taskIds: string[] = []) {
  const run = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
const events = () => mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[];

describe('tasks CRUD (task 19)', () => {
  it('creates with keys, defaults, deps by key, parent and milestone; reads by key or id', async () => {
    const m = mdb.repos.milestones.create({ project_id: project.id, key: 'M1', title: 'Core' });
    const a = await add({ title: 'First', acceptance: ['works'], labels: [' api ', 'api', ''] });
    expect(a).toMatchObject({
      key: 'SM-1',
      status: 'ready',
      source: 'owner',
      created_by: 'owner',
      priority: 2,
      type: 'feature',
      labels: ['api'],
      attempts: 0,
      max_attempts: 3,
    });
    const epic = await add({ title: 'Epic' });
    const b = await add({
      title: 'Second',
      depends_on: ['SM-1'],
      parent_id: epic.id,
      milestone_id: m.id,
      status: 'backlog',
    });
    expect(b).toMatchObject({
      key: 'SM-3',
      depends_on: [a.id],
      parent_id: epic.id,
      milestone_id: m.id,
      status: 'backlog',
    });
    expect((await call('GET', '/tasks/SM-3')).body).toMatchObject({ id: b.id });
    expect((await call('GET', `/tasks/${b.id}`)).body).toMatchObject({ key: 'SM-3' });
    expect((await call('GET', '/tasks/SM-99')).status).toBe(404);
    expect(events().map((e) => e.type)).toEqual(['task.created', 'task.created', 'task.created']);
    expect(events()[0]?.data).toMatchObject({ task: { key: 'SM-1' } });
  });

  it('accepts task refs in bodies case-insensitively; a bad ref names the format (task 208)', async () => {
    const a = await add({ title: 'First' });
    const b = await add({ title: 'Second', depends_on: ['sm-1'] });
    expect(b).toMatchObject({ depends_on: [a.id] });
    expect(await add({ title: 'Part', parent_id: 'sm-1' })).toMatchObject({ parent_id: a.id });
    const c = await add({ title: 'Third' });
    const patched = await call<Task>('PATCH', `/tasks/${c.key}`, { depends_on: [' sm-2 ', a.id.toLowerCase()] });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.depends_on).toEqual([b.id, a.id]);
    const bad = await call<{ error: { message: string; details?: unknown } }>('POST', '/projects/sync-music/tasks', {
      title: 'x',
      depends_on: ['not a key'],
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('expected a task key like ALP-1 or a task ULID');
  });

  it('validates deps, parents, milestones, source and cycles', async () => {
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = await add({ title: 'Foreign' }, owner, 'other');
    const a = await add({ title: 'A' });
    // Cross-project dependencies are allowed; a parent must be in the same project.
    expect((await add({ title: 'X', depends_on: [foreign.key] })).depends_on).toEqual([foreign.id]);
    const otherM = mdb.repos.milestones.create({ project_id: other.id, key: 'M1', title: 'x' });
    for (const payload of [
      { title: 'Y', depends_on: ['SM-404'] },
      { title: 'Y', parent_id: foreign.id },
      { title: 'Y', milestone_id: otherM.id },
      { title: 'Y', status: 'done' },
      { title: 'Y', priority: 9 },
      { title: '' },
    ]) {
      expect((await call('POST', '/projects/sync-music/tasks', payload)).status, JSON.stringify(payload)).toBe(400);
    }
    const b = await add({ title: 'B', depends_on: [a.key] });
    expect((await call('PATCH', `/tasks/${a.key}`, { depends_on: [b.key] })).status).toBe(400);
    expect((await call('PATCH', `/tasks/${a.key}`, { depends_on: [a.key] })).status).toBe(400);
    expect((await call('PATCH', `/tasks/${a.key}`, { parent_id: a.key })).status).toBe(400);
    const c = await add({ title: 'C', parent_id: a.id });
    expect((await call('PATCH', `/tasks/${a.key}`, { parent_id: c.key })).status).toBe(400);
    // Agents cannot pretend to be the owner.
    const dev = runToken('dev');
    expect((await call('POST', '/projects/sync-music/tasks', { title: 'Z', source: 'owner' }, dev)).status).toBe(400);
    expect(await add({ title: 'Z' }, dev)).toMatchObject({
      source: 'agent',
      created_by: expect.stringMatching(/^run:/),
    });
    expect(await add({ title: 'T' }, runToken('test'))).toMatchObject({ source: 'test' });
  });

  it('patches fields and deletes, cleaning dependencies and children', async () => {
    const a = await add({ title: 'A' });
    const b = await add({ title: 'B', depends_on: [a.key] });
    const part = await add({ title: 'Part', parent_id: a.key });
    // A status needs a reason (task VM-344).
    expect((await call('PATCH', `/tasks/${a.key}`, { title: 'A2', status: 'done' })).status).toBe(400);
    const patched = await call<Task>('PATCH', `/tasks/${a.key}`, { title: 'A2', priority: 0, labels: ['x'] });
    expect(patched.body).toMatchObject({ title: 'A2', priority: 0, status: 'ready', labels: ['x'] });
    expect((await call('DELETE', `/tasks/${a.key}`)).status).toBe(200);
    expect((await call('GET', `/tasks/${a.key}`)).status).toBe(404);
    expect((await call('GET', `/tasks/${b.key}`)).body).toMatchObject({ depends_on: [] });
    expect((await call('GET', `/tasks/${part.key}`)).body).toMatchObject({ parent_id: null });
    // Keys are never reused.
    expect((await add({ title: 'C' })).key).toBe('SM-4');
    expect(events().map((e) => e.type)).toContain('task.deleted');
    expect((await call('DELETE', `/tasks/${b.key}`, undefined, runToken('dev'))).status).toBe(403);
  });

  it('filters by status, source, mode, milestone, label and q', async () => {
    const m = mdb.repos.milestones.create({ project_id: project.id, key: 'M2', title: 'Two' });
    await add({ title: 'Login page', labels: ['ui'], mode: 'dev' });
    await add({ title: 'API tokens', description: 'scoped login tokens', milestone_id: m.id, status: 'backlog' });
    await add({ title: 'Verify', mode: 'test' }, runToken('dev'));
    const keys = async (q: string) =>
      (await call<{ items: Task[] }>('GET', `/projects/sync-music/tasks${q}`)).body.items.map((t) => t.key);
    expect(await keys('')).toEqual(['SM-1', 'SM-2', 'SM-3']);
    expect(await keys('?status=backlog')).toEqual(['SM-2']);
    expect(await keys('?source=agent')).toEqual(['SM-3']);
    expect(await keys('?mode=test')).toEqual(['SM-3']);
    expect(await keys('?milestone=M2')).toEqual(['SM-2']);
    expect(await keys(`?milestone=${m.id}`)).toEqual(['SM-2']);
    expect(await keys('?milestone=M9')).toEqual([]);
    expect(await keys('?label=ui')).toEqual(['SM-1']);
    expect(await keys('?q=LOGIN')).toEqual(['SM-1', 'SM-2']);
    expect(await keys('?q=sm-3')).toEqual(['SM-3']);
    expect((await call('GET', '/projects/sync-music/tasks?status=nope')).status).toBe(400);
  });
});

describe('task status machine (task 19)', () => {
  it('walks the happy path: ready → in_progress → review → done (dev run, test run)', async () => {
    const t = await add({ title: 'Feature' });
    const dev = runToken('dev');
    const started = await act(t.key, 'start', dev);
    expect(started.body).toMatchObject({ status: 'in_progress', started_at: expect.any(String) });
    expect((await act(t.key, 'review', dev)).body.status).toBe('review');
    // The test session starts after the review: the work is in its checkout (VM-1962).
    const test = runToken('test');
    // Dev runs never set done; test runs cannot start.
    expect((await act(t.key, 'done', dev)).status).toBe(403);
    expect((await act(t.key, 'start', test)).status).toBe(403);
    const done = await act(t.key, 'verify', test);
    expect(done.body).toMatchObject({ status: 'done', done_at: expect.any(String) });
    const upd = events().filter((e) => e.type === 'task.updated');
    expect(upd.map((e) => [e.data.from, e.data.to])).toEqual([
      ['ready', 'in_progress'],
      ['in_progress', 'review'],
      ['review', 'done'],
    ]);
  });

  it('owner_review: verify → verified + approval inbox item; only the owner closes it', async () => {
    const t = await add({ title: 'Needs review', owner_review: true });
    const dev = runToken('dev');
    await act(t.key, 'start', dev);
    await act(t.key, 'review', dev);
    const test = runToken('test');
    expect((await act(t.key, 'done', test)).status).toBe(409);
    const verified = await act(t.key, 'verify', test, 'all acceptance criteria pass');
    expect(verified.body.status).toBe('verified');
    const items = mdb.repos.inbox.list({ project_id: project.id }) as InboxItem[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'approval', task_ids: [t.id], context: 'all acceptance criteria pass' });
    expect(events().some((e) => e.type === 'inbox.created')).toBe(true);
    expect((await act(t.key, 'done', test)).status).toBe(409);
    expect((await act(t.key, 'done')).body.status).toBe('done');
  });

  it('require_test_verification: false — a dev run’s review completes the task (owner_review still asks) (task 51)', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { require_test_verification: false } } as never);
    const dev = runToken('dev');
    const plain = await add({ title: 'No test run needed' });
    await act(plain.key, 'start', dev);
    expect((await act(plain.key, 'review', dev, 'tests pass')).body).toMatchObject({
      status: 'done',
      done_at: expect.any(String),
    });
    const reviewed = await add({ title: 'Owner looks', owner_review: true });
    await act(reviewed.key, 'start', dev);
    expect((await act(reviewed.key, 'review', dev)).body.status).toBe('verified');
    const [item] = mdb.repos.inbox.list({ project_id: project.id, status: 'open' }) as InboxItem[];
    expect(item).toMatchObject({ type: 'approval', task_ids: [reviewed.id] });
    expect(item!.context).toMatch(/require_test_verification: false/);
    // On by default: review stays review until a test run verifies.
    mdb.repos.projects.update(project.id, { config_overrides: {} } as never);
    const t = await add({ title: 'Needs a test run' });
    await act(t.key, 'start', dev);
    expect((await act(t.key, 'review', dev)).body.status).toBe('review');
  });

  it('reject → ready with attempts+1 and the note as handoff; max_attempts → blocked + inbox item', async () => {
    const t = await add({ title: 'Flaky', max_attempts: 2 });
    const cycle = async (note: string) => {
      // Rejection ends both claims. Each attempt gets a new worker and a checkout with that review.
      const dev = runToken('dev');
      await act(t.key, 'start', dev);
      await act(t.key, 'review', dev);
      return act(t.key, 'reject', runToken('test'), note);
    };
    const r1 = await cycle('button misaligned');
    expect(r1.body).toMatchObject({ status: 'ready', attempts: 1, handoff: 'Rejected (attempt 1): button misaligned' });
    const r2 = await cycle('still broken');
    expect(r2.body).toMatchObject({ status: 'blocked', attempts: 2 });
    const items = mdb.repos.inbox.list({ project_id: project.id }) as InboxItem[];
    expect(items).toMatchObject([{ type: 'blocked', blocking: true, task_ids: [t.id] }]);
    expect(items[0]?.context).toMatch(/Rejected 2 times.*still broken/);
    expect((await act(t.key, 'reopen')).body).toMatchObject({ status: 'ready', attempts: 2 });
  });

  it('rejects illegal transitions with 409 and role-forbidden actions with 403', async () => {
    const t = await add({ title: 'T' });
    const dev = runToken('dev');
    const merge = runToken('merge');
    const illegal: [string, string][] = [
      ['review', 'ready'],
      ['verify', 'ready'],
      ['reject', 'ready'],
    ];
    for (const [action, from] of illegal) {
      const r = await act(t.key, action);
      expect(r.status, `${action} from ${from}`).toBe(409);
      expect(r.body.error?.code).toBe('invalid_transition');
    }
    // A merge run starts only merge tasks (VM-885); the owner starts it.
    expect((await act(t.key, 'start', merge)).status).toBe(403);
    expect((await act(t.key, 'start')).body.status).toBe('in_progress');
    expect((await act(t.key, 'start', dev)).status).toBe(409);
    for (const action of ['verify', 'done', 'reject', 'reopen', 'cancel']) {
      expect((await act(t.key, action, dev)).status, action).toBe(403);
    }
    expect((await act(t.key, 'block', dev, 'need API key')).body.status).toBe('blocked');
    expect((await act(t.key, 'start')).status).toBe(409);
    expect((await act(t.key, 'cancel')).body.status).toBe('cancelled');
    expect((await act(t.key, 'cancel')).status).toBe(409);
    expect((await act(t.key, 'done')).status).toBe(409);
    expect((await act(t.key, 'reopen')).body).toMatchObject({ status: 'ready', done_at: null });
    // Owner may close any open task directly; backlog → ready via reopen.
    const b = await add({ title: 'Idea', status: 'backlog' });
    expect((await act(b.key, 'start')).status).toBe(409);
    expect((await act(b.key, 'reopen')).body.status).toBe('ready');
    // …and back to the backlog with unready (task 542): ready only, not for runs.
    expect((await act(b.key, 'unready', dev)).status).toBe(403);
    expect((await act(b.key, 'unready')).body.status).toBe('backlog');
    expect((await act(b.key, 'unready')).status).toBe(409);
    expect((await act(b.key, 'done')).body.status).toBe('done');
  });

  it('start is a no-op for the run that holds the task, a conflict for every other run (VM-1766)', async () => {
    const t = await add({ title: 'Held' });
    const dev = runToken('dev');
    const first = await act(t.key, 'start', dev);
    expect(first.body.status).toBe('in_progress');
    // The holder's second start answers the task as it is (merge runs start what dispatch started for them).
    const again = await act(t.key, 'start', dev);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: 'in_progress', version: first.body.version });
    // Another run hears which run took it (VM-1772).
    const other = await act(t.key, 'start', runToken('dev'));
    expect(other.status).toBe(409);
    expect(other.body.error?.code).toBe('taken_by_run');
  });

  it('handoff replaces, assumptions append; scopes per API.md', async () => {
    const t = await add({ title: 'T' });
    const dev = runToken('dev');
    await call('POST', `/tasks/${t.key}/handoff`, { text: 'first' }, dev);
    const h = await call<Task>('POST', `/tasks/${t.key}/handoff`, { text: 'second' }, dev);
    expect(h.body.handoff).toBe('second');
    await call('POST', `/tasks/${t.key}/assumptions`, { text: 'uses port 3100' }, dev);
    const a = await call<Task>('POST', `/tasks/${t.key}/assumptions`, { text: 'English UI', risky: true }, dev);
    // Each assumption carries the marker of its agent-decision inbox item (task VM-97); only a risky one is an open
    // card, the other is recorded confirmed (VM-1621).
    expect(a.body.assumptions).toEqual([
      expect.stringMatching(/^Answered: uses port 3100 \(inbox \w{26}; recorded without a card\)$/),
      expect.stringMatching(/^English UI \(inbox \w{26}; open until answered\)$/),
    ]);
    expect((await call('POST', `/tasks/${t.key}/assumptions`, { text: 'x' })).status).toBe(403);
    expect((await call('POST', `/tasks/${t.key}/handoff`, { text: '' }, dev)).status).toBe(400);
  });

  it('confines project controllers and runs to their project', async () => {
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = await add({ title: 'Foreign' }, owner, 'other');
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const dev = runToken('dev');
    expect((await call('GET', '/projects/other/tasks', undefined, ctl)).status).toBe(403);
    expect((await call('GET', `/tasks/${foreign.key}`, undefined, dev)).status).toBe(403);
    expect((await act(foreign.key, 'cancel', ctl)).status).toBe(403);
    expect((await call('POST', '/projects/other/tasks', { title: 'x' }, dev)).status).toBe(403);
    const otherDev = runToken('dev', other.id);
    expect((await act(foreign.key, 'start', otherDev)).body.status).toBe('in_progress');
  });
});

describe('POST /tasks/bulk (task 19)', () => {
  it('applies ops independently with per-op results and aliases', async () => {
    const res = await call<TaskBulkResult>('POST', '/tasks/bulk', {
      ops: [
        { op: 'create', project_id: project.id, ref: 'ext-1', task: { title: 'One' } },
        { op: 'create', project_id: project.id, ref: 'ext-2', task: { title: 'Two', depends_on: ['ext-1'] } },
        { op: 'update', id: 'ext-2', patch: { priority: 0 } },
        { op: 'action', id: 'SM-1', action: 'start' },
        { op: 'action', id: 'SM-1', action: 'verify' },
        { op: 'delete', id: 'SM-404' },
        { op: 'create', project_id: project.id, task: { title: 'Three', depends_on: ['ext-3'] } },
        { op: 'create', project_id: project.id, ref: 'ext-3', task: { title: 'Four' } },
      ],
    });
    expect(res.status).toBe(200);
    const r = res.body.results;
    expect(r.map((x) => x.ok)).toEqual([true, true, true, true, false, false, true, true]);
    expect(r[1]?.task?.depends_on).toEqual([r[0]?.task?.id]);
    expect(r[2]?.task?.priority).toBe(0);
    expect(r[4]?.error?.code).toBe('invalid_transition');
    expect(r[5]?.error?.code).toBe('not_found');
    // Forward reference resolved after all ops.
    expect(r[6]?.task?.depends_on).toEqual([r[7]?.task?.id]);
  });

  it('confines a project controller to its project', async () => {
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = await add({ title: 'Foreign' }, owner, 'other');
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const res = await call<TaskBulkResult>(
      'POST',
      '/tasks/bulk',
      {
        ops: [
          { op: 'create', project_id: other.id, task: { title: 'x' } },
          { op: 'delete', id: foreign.key },
          { op: 'create', project_id: project.id, task: { title: 'mine' } },
        ],
      },
      ctl,
    );
    expect(res.body.results.map((x) => [x.ok, x.error?.code])).toEqual([
      [false, 'not_found'],
      [false, 'not_found'],
      [true, undefined],
    ]);
    expect((await call('GET', `/tasks/${foreign.key}`)).status).toBe(200);
    expect((await call('POST', '/tasks/bulk', { ops: [] })).status).toBe(400);
    // Run tokens file in bulk (VM-880), but their delete ops are refused op by op.
    const runBulk = await call<TaskBulkResult>(
      'POST',
      '/tasks/bulk',
      { ops: [{ op: 'delete', id: 'x' }] },
      runToken('dev'),
    );
    expect(runBulk.status).toBe(200);
    expect(runBulk.body.results[0]).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('imports a 100-task backlog with backward and forward dependencies', async () => {
    const imp = mdb.repos.projects.create({ slug: 'vibe-import', name: 'Vibe Import', key_prefix: 'IMP' });
    // A generated backlog shaped like a real import: milestones of 10 tasks, chains, fan-in and forward references.
    const fixture = {
      ops: Array.from({ length: 100 }, (_, i) => {
        const deps = new Set<string>();
        if (i % 10 !== 0) deps.add(`T-${i - 1}`);
        if (i >= 10 && i % 7 === 0) deps.add(`T-${i - 10}`);
        if (i % 10 === 5 && (i + 5) % 7 !== 0 && i + 5 < 100) deps.add(`T-${i + 5}`); // forward reference
        const task: { title: string; depends_on?: string[]; status?: 'backlog' } = {
          title: `[M${Math.floor(i / 10)}] Task ${i}`,
        };
        if (deps.size > 0) task.depends_on = [...deps];
        if (i % 4 === 0) task.status = 'backlog';
        return { ref: `T-${i}`, task };
      }),
    };
    const ops = fixture.ops.map((o) => ({ op: 'create', project_id: imp.id, ref: o.ref, task: o.task }));
    const res = await call<TaskBulkResult>('POST', '/tasks/bulk', { ops });
    expect(res.status).toBe(200);
    const failed = res.body.results.filter((r) => !r.ok);
    expect(failed).toEqual([]);
    const tasks = mdb.repos.tasks.list(imp.id);
    expect(tasks).toHaveLength(fixture.ops.length);
    const byRef = new Map(fixture.ops.map((o, i) => [o.ref, res.body.results[i]?.task as Task]));
    for (const o of fixture.ops) {
      const t = byRef.get(o.ref) as Task;
      expect(t.title).toBe(o.task.title);
      const want = (o.task.depends_on ?? []).map((d) => byRef.get(d)?.id).sort();
      expect([...(mdb.repos.tasks.get(t.id)?.depends_on ?? [])].sort(), o.ref).toEqual(want);
    }
    expect(tasks.filter((t) => t.status === 'backlog').length).toBeGreaterThan(0);
  });
});

describe('runs cancel duplicates (tasks VM-243, VM-885)', () => {
  it('a run cancels a run-created task with a reason and duplicate_of; bare cancels are refused', async () => {
    const dev = runToken('dev');
    const otherRun = runToken('dev');
    const original = await add({ title: 'Background tasks in the UI' });
    // A run (not necessarily this one) filed a duplicate of an existing task.
    const dup = await add({ title: 'Show background jobs' }, otherRun);
    expect(dup.created_by).toMatch(/^run:/);
    const cancel = (key: string, body: object, bearer = dev) =>
      call<Task & { error?: { code: string; message: string } }>('POST', `/tasks/${key}/cancel`, body, bearer);
    // Without a reason or without duplicate_of: 400; duplicate_of must be another task of the project.
    expect((await cancel(dup.key, { duplicate_of: original.key })).status).toBe(400);
    expect((await cancel(dup.key, { note: 'same thing' })).status).toBe(400);
    expect((await cancel(dup.key, { note: 'same thing', duplicate_of: dup.key })).status).toBe(400);
    expect((await cancel(dup.key, { note: 'same thing', duplicate_of: 'NOPE-9' })).status).toBe(400);
    // Owner-filed duplicates too since VM-885 (packages/master/test/task-actions.test.ts).
    const done = await cancel(dup.key, { note: 'VM covers it fully', duplicate_of: original.key });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('cancelled');
    const ev = events().find((e) => e.type === 'task.updated' && e.task_id === dup.id && /cancel/.test(e.summary));
    expect(JSON.stringify(ev?.data)).toContain(`Duplicate of ${original.key}: VM covers it fully`);
    // Already cancelled: 409.
    expect((await cancel(dup.key, { note: 'again', duplicate_of: original.key })).status).toBe(409);
    // Other actions keep their run rules: a dev run still cannot complete a task.
    expect((await act(original.key, 'done', dev)).status).toBe(403);
  });
});

describe('GET /tasks/lookup (task VM-159)', () => {
  it('previews tasks of any project by key in one call; unknown and malformed keys are left out; owner only', async () => {
    mdb.repos.projects.create({ slug: 'ao3', name: 'AO3', key_prefix: 'AO3' });
    const m = mdb.repos.milestones.create({ project_id: project.id, key: 'M1', title: 'Core' });
    const a = await add({
      title: 'First',
      description: '```\ncode\n```\nLine one\n\nLine two\n' + 'x'.repeat(400),
      milestone_id: m.id,
      priority: 1,
      type: 'bug',
    });
    await add({ title: 'Other side' }, owner, 'ao3');
    const token = runToken('dev');
    expect((await act('SM-1', 'start', token)).status).toBe(200);
    const run = mdb.repos.runs.list()[0]!;
    mdb.repos.runs.update(run.id, { status: 'running' });

    const r = await call<{ items: Record<string, unknown>[] }>(
      'GET',
      '/tasks/lookup?keys=sm-1,AO3-1,SM-404,not a key,SM-1',
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.map((i) => i.key)).toEqual(['SM-1', 'AO3-1']);
    const first = r.body.items[0]!;
    expect(first).toMatchObject({
      id: a.id,
      project_slug: 'sync-music',
      title: 'First',
      status: 'in_progress',
      priority: 1,
      type: 'bug',
      milestone: { id: m.id, key: 'M1', title: 'Core' },
      run_id: run.id,
    });
    expect(String(first.excerpt).startsWith('Line one\nLine two\nxxx')).toBe(true);
    expect(String(first.excerpt).length).toBeLessThanOrEqual(240);
    expect(r.body.items[1]).toMatchObject({ project_slug: 'ao3', run_id: null, milestone: null });

    const many = Array.from({ length: 101 }, (_, i) => `SM-${i + 1}`).join(',');
    expect((await call('GET', `/tasks/lookup?keys=${many}`)).status).toBe(400);
    expect((await call('GET', '/tasks/lookup?keys=SM-1', undefined, token)).status).toBe(403);
  });
});

describe('owner and controllers edit tasks freely (task VM-344)', () => {
  const ctl = () => tokens.create({ scope: `controller:${project.id}` }).secret;
  const setStatus = (key: string, status: string, reason: string | undefined, bearer: string) =>
    call<Task & { error?: { code: string; message: string } }>(
      'PATCH',
      `/tasks/${key}`,
      { status, ...(reason === undefined ? {} : { reason }) },
      bearer,
    );
  const run = (mode: 'dev' | 'test' | 'research', status: 'running' | 'queued', taskIds: string[]) =>
    mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
      task_ids: taskIds,
    } as never);

  it('a controller sets any status with a reason; history and Activity record it', async () => {
    const c = ctl();
    const t = await add({ title: 'Anything' });
    expect((await setStatus(t.key, 'review', undefined, c)).status).toBe(400);
    expect((await setStatus(t.key, 'review', 'too short', c)).body.error?.message).toMatch(/at least 10/);
    // Every status from every other status, through the whole set.
    const order = [
      'in_progress',
      'review',
      'ready',
      'waiting',
      'ready',
      'verified',
      'in_progress',
      'blocked',
      'review',
    ];
    for (const to of [...order, 'done', 'backlog', 'cancelled', 'waiting', 'done', 'ready', 'cancelled', 'ready']) {
      const r = await setStatus(t.key, to, `controller moves it to ${to}`, c);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.status).toBe(to);
      expect(r.body.done_at === null).toBe(to !== 'done');
    }
    const moves = events().filter((e) => (e.data as { action?: string }).action === 'set_status');
    expect(moves).toHaveLength(17);
    expect(moves[0]).toMatchObject({
      actor: expect.stringMatching(/^controller/),
      summary: `${t.key}: controller set status ready → in_progress: controller moves it to in_progress`,
      data: { from: 'ready', to: 'in_progress', note: 'controller moves it to in_progress' },
    });
    // Each version in the task history links the event that says what happened.
    const history = await call<{ items: { event_seq: number | null; data: { status: string } }[] }>(
      'GET',
      `/history?entity=task&id=${t.id}`,
    );
    expect(history.status).toBe(200);
    const newest = history.body.items[0]!;
    expect(newest.data.status).toBe('ready');
    expect(events().find((e) => e.seq === newest.event_seq)?.summary).toBe(
      `${t.key}: controller set status cancelled → ready: controller moves it to ready`,
    );
    // The same status is no move.
    expect((await setStatus(t.key, 'ready', 'still ready, nothing to do', c)).status).toBe(200);
    expect(events().filter((e) => (e.data as { action?: string }).action === 'set_status')).toHaveLength(17);
    // A reason alone is refused.
    expect((await call('PATCH', `/tasks/${t.key}`, { reason: 'a reason without status' }, c)).status).toBe(400);
  });

  it('a reason goes with any field edit and lands in the history (task VM-854)', async () => {
    const c = ctl();
    const t = await add({ title: 'Edit with a note' });
    const r = await call<Task>(
      'PATCH',
      `/tasks/${t.key}`,
      { acceptance: ['works'], reason: 'the owner narrowed the scope' },
      c,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.acceptance).toEqual(['works']);
    const ev = events()
      .filter((e) => e.task_id === t.id && (e.data as { fields?: string[] }).fields)
      .at(-1)!;
    expect(ev).toMatchObject({
      summary: `${t.key} updated (acceptance): the owner narrowed the scope`,
      data: { fields: ['acceptance'], note: 'the owner narrowed the scope' },
    });
    const history = await call<{ items: { event_seq: number | null }[] }>('GET', `/history?entity=task&id=${t.id}`);
    expect(events().find((e) => e.seq === history.body.items[0]!.event_seq)?.summary).toBe(ev.summary);
    // A run may give a note on its own field edit too (on a task it holds, VM-886); status stays closed to it.
    const dev = runToken('dev', project.id, [t.id]);
    const byRun = await call<Task>('PATCH', `/tasks/${t.key}`, { title: 'Renamed', reason: 'clearer title' }, dev);
    expect(byRun.status, JSON.stringify(byRun.body)).toBe(200);
    expect(events().at(-1)?.summary).toBe(`${t.key} updated (title): clearer title`);
  });

  it('blocked and verified open their inbox items; leaving resolves them; requests release their waiters', async () => {
    const c = ctl();
    const t = await add({ title: 'Inbox follows' });
    await setStatus(t.key, 'blocked', 'needs the owner to decide', c);
    const open = () => mdb.repos.inbox.list({ project_id: project.id, status: 'open' });
    expect(open().map((i) => [i.type, i.context])).toEqual([['blocked', 'needs the owner to decide']]);
    await setStatus(t.key, 'verified', 'the owner looked at it already', c);
    expect(open().map((i) => i.type)).toEqual(['approval']);
    await setStatus(t.key, 'ready', 'back for one more pass', c);
    expect(open()).toEqual([]);
    // A request set to done releases the task waiting on it.
    const caller = await add({ title: 'Caller' });
    const req = await add({ title: 'Request', type: 'request' });
    mdb.repos.tasks.update(caller.id, { status: 'waiting', waiting_on: req.id });
    await setStatus(req.key, 'done', 'delivered by hand already', c);
    expect(mdb.repos.tasks.get(caller.id)).toMatchObject({ status: 'ready', waiting_on: null });
  });

  it('a running run holding the task is steered; a queued one drops it; others are left alone', async () => {
    const steered: [string, string][] = [];
    const spy = vi.spyOn(RunService.prototype, 'steer').mockImplementation(async (r, text) => {
      steered.push([r.id, text]);
      return r;
    });
    try {
      const c = ctl();
      const t = await add({ title: 'Held' });
      const other = await add({ title: 'Other' });
      const dev = run('dev', 'running', [t.id]);
      const queued = run('dev', 'queued', [t.id, other.id]);
      const bystander = run('test', 'running', [other.id]);
      await act(t.key, 'start');
      const r = await setStatus(t.key, 'ready', 'no run should hold this one', c);
      expect(r.status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered).toEqual([
        [
          dev.id,
          `[VibeMachine] The controller set ${t.key} from in_progress to ready: no run should hold this one\n` +
            'Stop working on it: commit what you have, write its handoff and take your next task with `vibem next`.',
        ],
      ]);
      expect(steered.some(([id]) => id === bystander.id)).toBe(false);
      expect(mdb.repos.runs.get(queued.id)?.task_ids).toEqual([other.id]);
      expect(mdb.repos.runs.get(dev.id)?.task_ids).toEqual([t.id]);
      // A test run holding a review task is steered off it as well.
      const tr = run('test', 'running', [other.id]);
      await setStatus(other.key, 'review', 'ready for a test run now', c);
      await new Promise((resolve) => setImmediate(resolve));
      steered.length = 0;
      await setStatus(other.key, 'backlog', 'not now, parked for later', c);
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered.map(([id]) => id).sort()).toEqual([bystander.id, tr.id].sort());
    } finally {
      spy.mockRestore();
    }
  });

  it('the owner closes a task in review without a test run: a running one cleans up first, a queued one drops it (VM-3175)', async () => {
    const steered: [string, string][] = [];
    const spy = vi.spyOn(RunService.prototype, 'steer').mockImplementation(async (r, text) => {
      steered.push([r.id, text]);
      return r;
    });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    try {
      const t = await add({ title: 'Measure the sound', type: 'test' });
      const builder = run('dev', 'running', [t.id]);
      await act(t.key, 'start');
      await act(t.key, 'review');
      const testing = run('test', 'running', [t.id]);
      const queued = run('test', 'queued', [t.id]);
      await settled();
      steered.length = 0;
      const r = await act(t.key, 'done', owner, 'measured on the device already');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await settled();
      expect(mdb.repos.tasks.get(t.id)?.status).toBe('done');
      const closing = events()
        .filter((e) => e.task_id === t.id && (e.data as { action?: string }).action === 'done')
        .at(-1);
      expect(closing).toMatchObject({
        actor: 'owner',
        summary: `${t.key}: review → done (done) — No test run: closed by owner: measured on the device already`,
      });
      // Only the test run is told, and told to put the device back before it ends; nothing stops it.
      expect(steered.map(([id]) => id)).toEqual([testing.id]);
      expect(steered[0]![1]).toMatch(/clean up what you started[^]*`vibem test-device release <name>`[^]*and end\.$/);
      expect(mdb.repos.runs.get(testing.id)?.status).toBe('running');
      expect(mdb.repos.runs.get(queued.id)?.task_ids).toEqual([]);
      expect(mdb.repos.runs.get(builder.id)?.task_ids).toEqual([t.id]);

      // A status set directly says the same to the test run.
      const other = await add({ title: 'Measure the light', type: 'test' });
      await setStatus(other.key, 'review', 'measured, waiting for a test run', ctl());
      const second = run('test', 'running', [other.id]);
      await settled();
      steered.length = 0;
      await setStatus(other.key, 'done', 'no second measurement needed', ctl());
      await settled();
      expect(steered.map(([id]) => id)).toEqual([second.id]);
      expect(steered[0]![1]).toContain('vibem test-device release');
    } finally {
      spy.mockRestore();
    }
  });

  it('a type change hands the task back to the mode that takes it now (VM-1596/VM-1617)', async () => {
    const steered: [string, string][] = [];
    const spy = vi.spyOn(RunService.prototype, 'steer').mockImplementation(async (r, text) => {
      steered.push([r.id, text]);
      return r;
    });
    const retype = (key: string, type: string) => call<Task>('PATCH', `/tasks/${key}`, { type }, ctl());
    const held = async (title: string, type: string) => {
      const t = await add({ title, type });
      mdb.repos.tasks.update(t.id, { status: 'in_progress' });
      return t;
    };
    try {
      // A running research run whose task became a chore is steered to hand it back; the task stays its own until it
      // releases it (with its notes in the handoff).
      const audit = await held('Audit and remove leftovers', 'research');
      const research = run('research', 'running', [audit.id]);
      expect((await retype(audit.key, 'chore')).status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered).toEqual([
        [
          research.id,
          `[VibeMachine] The controller changed ${audit.key}'s type from research to chore: a dev run takes it now, ` +
            'not this research run. Hand it back: commit what you have, write its handoff with your notes so far ' +
            `(\`vibem handoff ${audit.key} "…"\`), release it (\`vibem task release ${audit.key} -m "type changed from ` +
            'research to chore: a dev run takes it now"`) and take your next task with `vibem next`.',
        ],
      ]);
      expect(mdb.repos.tasks.get(audit.id)?.status).toBe('in_progress');

      // A research run not running yet drops it, and the task goes back to ready for the dev stream.
      steered.length = 0;
      const other = await held('Investigate the cache', 'research');
      const queued = run('research', 'queued', [other.id]);
      const res = await retype(other.key, 'chore');
      expect(res.body).toMatchObject({ type: 'chore', status: 'ready' });
      expect(mdb.repos.runs.get(queued.id)?.task_ids).toEqual([]);
      const released = mdb.repos.events
        .list({ project_id: project.id })
        .filter((e) => e.type === 'task.released' && e.task_id === other.id);
      expect(released).toHaveLength(1);

      // A dev run whose task becomes research (research runs take it) hands it back too; chore → bug keeps it.
      const feature = await held('Compare two caches', 'feature');
      const dev = run('dev', 'running', [feature.id]);
      await retype(feature.key, 'bug');
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered).toEqual([]);
      await retype(feature.key, 'research');
      await new Promise((resolve) => setImmediate(resolve));
      expect(steered.map(([id, text]) => [id, text.split(':')[0]])).toEqual([
        [dev.id, `[VibeMachine] The controller changed ${feature.key}'s type from bug to research`],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a controller sets every field incl. source owner and attempts; a run cannot', async () => {
    const c = ctl();
    const m = mdb.repos.milestones.create({ project_id: project.id, key: 'M1', title: 'One' });
    const parent = await add({ title: 'Parent' });
    const dep = await add({ title: 'Dep' });
    const t = await add({ title: 'Relayed', source: 'owner' }, c);
    expect(t).toMatchObject({ source: 'owner', created_by: expect.stringMatching(/^controller/) });
    const patch = {
      title: 'Relayed (owner asked)',
      description: 'The owner asked for it in chat.',
      acceptance: ['works'],
      type: 'bug',
      priority: 0,
      milestone_id: m.id,
      parent_id: parent.key,
      depends_on: [dep.key],
      labels: ['a', 'b'],
      mode: 'test',
      requirements: { devices: ['gpu'] },
      model_override: { dev: 'claude-opus-5-5' },
      owner_review: true,
      attempts: 2,
      max_attempts: 5,
      source: 'controller',
    };
    const r = await call<Task>('PATCH', `/tasks/${t.key}`, patch, c);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      ...patch,
      parent_id: parent.id,
      depends_on: [dep.id],
    });
    expect((await call<Task>('PATCH', `/tasks/${t.key}`, { source: 'owner' }, c)).body.source).toBe('owner');
    // Runs: none of the owner/controller-only fields, and no owner source.
    const dev = runToken('dev');
    for (const body of [
      { source: 'agent' },
      { attempts: 0 },
      { status: 'done', reason: 'a run tries to close it' },
      { owner_review: false },
    ]) {
      const res = await call('PATCH', `/tasks/${t.key}`, body, dev);
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    expect((await call('POST', '/projects/sync-music/tasks', { title: 'x', source: 'owner' }, dev)).status).toBe(400);
  });

  it('deleting a task stays unconfirmed for controllers (decision 2026-11-27, task 147)', async () => {
    const t = await add({ title: 'Delete me' });
    expect((await call('DELETE', `/tasks/${t.key}`, undefined, ctl())).status).toBe(200);
  });
});

describe('new tasks inherit a milestone (VM-340)', () => {
  it("parent's, else the asking task's, else the creating run's current task's; explicit null keeps none", async () => {
    const m1 = mdb.repos.milestones.create({ project_id: project.id, key: 'M1', title: 'One' });
    const m2 = mdb.repos.milestones.create({ project_id: project.id, key: 'M2', title: 'Two' });
    const m3 = mdb.repos.milestones.create({ project_id: project.id, key: 'M3', title: 'Three' });
    const parent = await add({ title: 'Parent', milestone_id: m1.id });
    const asking = await add({ title: 'Asking', milestone_id: m2.id });
    // The parent wins over everything; an explicit milestone over the parent; null keeps none.
    expect((await add({ title: 'Sub', parent_id: parent.key })).milestone_id).toBe(m1.id);
    expect((await add({ title: 'Sub 2', parent_id: parent.key, milestone_id: m3.id })).milestone_id).toBe(m3.id);
    expect((await add({ title: 'Sub 3', parent_id: parent.key, milestone_id: null })).milestone_id).toBeNull();
    expect((await add({ title: 'Research', type: 'research', for_task_id: asking.key })).milestone_id).toBe(m2.id);
    // Created by a run: the milestone of the task it is on (newest in_progress), else its first task.
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const bearer = tokens.create({ scope: `run:${run.id}` }).secret;
    const done = await add({ title: 'Earlier', milestone_id: m3.id });
    mdb.repos.runs.update(run.id, { task_ids: [done.id, asking.id] });
    expect((await add({ title: 'Found on the way' }, bearer)).milestone_id).toBe(m3.id); // none in progress: first
    mdb.repos.tasks.update(asking.id, { status: 'in_progress' });
    expect((await add({ title: 'Found later' }, bearer)).milestone_id).toBe(m2.id);
    expect((await add({ title: 'Kept bare', milestone_id: null }, bearer)).milestone_id).toBeNull();
    // Neither a parent nor a run: none.
    expect((await add({ title: 'Owner idea' })).milestone_id).toBeNull();
  });
});
