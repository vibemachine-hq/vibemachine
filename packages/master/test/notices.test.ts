// Non-blocking notices (task VM-882, VM-803 T-notices, SPEC §4.5): `vibem notice` creates an inbox item nobody has to
// answer — no controller turn, no push, not a "Needs you" point; with a lane it reaches the lane's next dev runs until
// the lane's next merge, with tasks it becomes task notes.
import type { ActivityEvent, InboxItem, Lane, Project, RunMode, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { PushService } from '../src/push/service.js';
import { assembleContext } from '../src/runs/context.js';
import { laneNotices } from '../src/runs/dispatch.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;

beforeEach(async () => {
  clock = Date.parse('2026-12-07T08:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

type Err = { error?: { code: string; message: string } };
async function call<T = InboxItem>(method: string, url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method: method as 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & Err };
}

function newRun(mode: RunMode = 'dev', laneId: string | null = null) {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    lane_id: laneId,
  } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}
const newLane = (name = 'Rights'): Lane =>
  mdb.repos.lanes.create({
    project_id: project.id,
    name,
    task_ids: [],
    filter: null,
    owned_paths: ['packages/**'],
    justification: 'test',
    created_by: 'owner',
  });
const newTask = (): Task =>
  mdb.repos.tasks.create({ project_id: project.id, title: 'Some task', created_by: 'owner', status: 'ready' });
const events = (type: string) =>
  (mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[]).filter((e) => e.type === type);

describe('vibem notice (POST /projects/:id/notices)', () => {
  it('creates an item nobody has to answer: low, not blocking, OK only; notice.created; no controller turn, no push', async () => {
    const run = newRun('dev');
    const res = await call(
      'POST',
      `/projects/${project.slug}/notices`,
      { text: 'Heads-up: the gate is slow\nDetails here' },
      run.token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const item = res.body;
    expect(item).toMatchObject({
      type: 'notice',
      title: 'Heads-up: the gate is slow',
      context: 'Heads-up: the gate is slow\nDetails here',
      urgency: 'low',
      blocking: false,
      default_option: 'ok',
      run_id: run.id,
      created_by: `run:${run.id}`,
      status: 'open',
    });
    expect(item.options.map((o) => o.key)).toEqual(['ok']);
    expect(item.auto_resolve_at).not.toBeNull();
    expect(events('notice.created').map((e) => (e.data as InboxItem).id)).toEqual([item.id]);
    // Never a controller session: no controller run was started or messaged.
    expect(mdb.repos.runs.list({ project_id: project.id, mode: 'controller' })).toEqual([]);
    // No push: the inbox event of a notice maps to no notification.
    const push = new PushService({ repos: mdb.repos } as never);
    const created = events('inbox.created').find((e) => (e.data as InboxItem).id === item.id)!;
    expect(push.payloadFor(created as never)).toBeNull();
    // Notices come only through this route, not as an inbox item type of POST /inbox.
    const direct = await call('POST', '/inbox', { type: 'notice', title: 'x' }, run.token);
    expect(direct.status).toBe(403);
  });

  it('OK reads it; otherwise it resolves itself after 7 days', async () => {
    const a = (await call('POST', `/projects/${project.id}/notices`, { text: 'one' })).body;
    const b = (await call('POST', `/projects/${project.id}/notices`, { text: 'two' })).body;
    expect((await call('POST', `/inbox/${a.id}/answer`, { option: 'ok' })).body.status).toBe('resolved');
    clock += 7 * 86_400_000 + 120_000;
    expect(app.inbox!.expireDue()).toBeGreaterThanOrEqual(1);
    const after = mdb.repos.inbox.get(b.id)!;
    expect(after.status).toBe('resolved');
    expect(after.answer?.option).toBe('ok');
  });

  it('--task links the tasks and adds the notice as a task note; unknown tasks and lanes are 400', async () => {
    const t = newTask();
    const run = newRun('test');
    const res = await call(
      'POST',
      `/projects/${project.id}/notices`,
      { text: 'VM-1 flakes on arm64', tasks: [t.key] },
      run.token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.task_ids).toEqual([t.id]);
    const notes = mdb.repos.taskNotes!.list(t.id);
    expect(notes.map((n) => n.text)).toEqual([`Heads-up from test run ${run.id}: VM-1 flakes on arm64`]);
    expect(events('task.note')).toHaveLength(1);
    expect(
      (await call('POST', `/projects/${project.id}/notices`, { text: 'x', tasks: ['NOPE-1'] }, run.token)).status,
    ).toBe(400);
    expect((await call('POST', `/projects/${project.id}/notices`, { text: 'x', lane: 'Z' }, run.token)).status).toBe(
      400,
    );
    expect((await call('POST', `/projects/${project.id}/notices`, { text: '   ' }, run.token)).status).toBe(400);
  });

  it('a config layer can deny notice.create', async () => {
    const run = newRun('dev');
    await call('PATCH', `/projects/${project.id}/config`, { permissions: { dev: { notice: { create: 'deny' } } } });
    expect((await call('POST', `/projects/${project.id}/notices`, { text: 'x' }, run.token)).status).toBe(403);
  });
});

describe('lane notices in the run context (laneNotices)', () => {
  it("shows a lane's notices to its dev runs until the lane's next merge", async () => {
    const lane = newLane();
    const other = newLane('Other');
    const poster = newRun('test');
    const post = async (text: string, laneRef: string) => {
      const r = await call('POST', `/projects/${project.id}/notices`, { text, lane: laneRef }, poster.token);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    const first = await post('main moved the config schema', lane.key);
    await post('not for this lane', other.key);
    expect(first.dedup_key).toBe(`notice-lane:${lane.id}`);
    let got = laneNotices(mdb.repos, project.id, lane.id);
    expect(got.notices?.lane).toBe(lane.key);
    expect(got.notices?.items.map((n) => n.text)).toEqual(['main moved the config schema']);
    expect(got.notices?.items[0]!.by).toBe(`run:${poster.id}`);

    // The lane's run merged: earlier notices are gone, later ones show; another lane's merge changes nothing.
    const laneRun = newRun('dev', lane.id);
    const otherRun = newRun('dev', other.id);
    mdb.repos.events.append({ type: 'run.merged', project_id: project.id, run_id: otherRun.id, actor: 'system' });
    expect(laneNotices(mdb.repos, project.id, lane.id).notices?.items).toHaveLength(1);
    mdb.repos.events.append({ type: 'run.merged', project_id: project.id, run_id: laneRun.id, actor: 'system' });
    expect(laneNotices(mdb.repos, project.id, lane.id)).toEqual({});
    await new Promise((r) => setTimeout(r, 5));
    await post('after the merge', lane.key);
    got = laneNotices(mdb.repos, project.id, lane.id);
    expect(got.notices?.items.map((n) => n.text)).toEqual(['after the merge']);

    // In the assembled prompt: a section of its own.
    const assembled = assembleContext({
      run: { id: laneRun.id, mode: 'dev' },
      project: { name: 'Shop', slug: 'shop' },
      harness: 'h',
      state: null,
      task: null,
      answers: [],
      memory: [],
      lastSummary: null,
      budgetTokens: 4000,
      notices: got.notices!,
    });
    expect(assembled.prompt).toContain(`## Heads-ups for lane ${lane.key} (since its last merge)`);
    expect(assembled.prompt).toMatch(new RegExp(`- Heads-up from run:${poster.id} \\(.+Z\\): after the merge`));
    expect(assembled.sections.map((s) => s.name)).toContain('notices');
  });
});
