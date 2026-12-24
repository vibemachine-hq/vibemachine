// Parallel lanes (SPEC §17.35, task 474): owner-only workflow.max_dev_runs gate, independence checks (task sets, task
// dependencies, owned paths), the justification in the lane history (VM-1595: no decision memory), close by hand and
// on its own, run tokens read only.
import type { LaneView, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
let ctl: string;
let project: Project;

beforeEach(async () => {
  // The fake clock starts now: "is this dependency merged" looks at runs of the last days by the real clock (VM-923).
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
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

async function call<T = LaneView>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  bearer = ctl,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; details?: never } } };
}
const L = '/projects/demo/lanes';
const task = async (body: object) => (await call<Task>('POST', '/projects/demo/tasks', body, owner)).body;
const allowLanes = async (n: number) =>
  expect((await call('PATCH', '/projects/demo/config', { workflow: { max_dev_runs: n } }, owner)).status).toBe(200);
const why = 'web UI and node runtime share no files and no task dependencies';

describe('lanes gate (decision 57)', () => {
  it('max_dev_runs 1: no lanes; controllers cannot raise workflow.max_dev_runs (also with the danger switch); the owner can', async () => {
    await allowLanes(1);
    const t = await task({ title: 'UI' });
    const body = { name: 'Web', tasks: [t.key], owned_paths: ['packages/web/**'], justification: why };
    const off = await call('POST', L, body);
    expect(off.status).toBe(409);
    expect(off.body.error?.details).toMatchObject({ reason: 'lanes_disabled', dev_runs: 1 });
    const raise = await call('PATCH', '/projects/demo/config', { workflow: { max_dev_runs: 2 } });
    expect(raise.status).toBe(403);
    // allow_security_changes does not open workflow.* to controllers.
    mdb.repos.config.put({ permissions_presets: { allow_security_changes: '2099-01-01T00:00:00.000Z' } });
    expect((await call('PATCH', '/projects/demo/config', { workflow: { max_dev_runs: 3 } })).status).toBe(403);
    await allowLanes(2);
    const opened = await call('POST', L, body);
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body).toMatchObject({ key: 'A', name: 'Web', status: 'open', owned_paths: ['packages/web/**'] });
    expect(opened.body.tasks.map((x) => x.key)).toEqual([t.key]);
    // Runs read lanes, never open them.
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const runTok = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('GET', L, undefined, runTok)).status).toBe(200);
    expect((await call('POST', L, body, runTok)).status).toBe(403);
  });

  it('refuses more open lanes than the owner allows', async () => {
    await allowLanes(2);
    const a = await task({ title: 'a' });
    const b = await task({ title: 'b' });
    const c = await task({ title: 'c' });
    expect(
      (await call('POST', L, { name: 'A', tasks: [a.key], owned_paths: ['a/**'], justification: why })).status,
    ).toBe(201);
    expect(
      (await call('POST', L, { name: 'B', tasks: [b.key], owned_paths: ['b/**'], justification: why })).status,
    ).toBe(201);
    const third = await call('POST', L, { name: 'C', tasks: [c.key], owned_paths: ['c/**'], justification: why });
    expect(third.status).toBe(409);
    expect(third.body.error?.details).toMatchObject({ reason: 'lane_limit', dev_runs: 2 });
  });
});

describe('independence checks', () => {
  beforeEach(() => allowLanes(3));

  it('opens a lane with a page file beside a page glob of another lane in the same directory (VM-300)', async () => {
    const nodes = await task({ title: 'Nodes page' });
    const search = await task({ title: 'Search page' });
    const pages = 'packages/web/src/pages';
    const b = await call('POST', L, {
      name: 'Nodes',
      tasks: [nodes.key],
      owned_paths: [`${pages}/NodesPage*`],
      justification: why,
    });
    expect(b.status).toBe(201);
    const c = await call('POST', L, {
      name: 'Search',
      tasks: [search.key],
      owned_paths: [`${pages}/SearchPage.tsx`, `${pages}/Usage*`],
      justification: why,
    });
    expect(c.status).toBe(201);
    const clash = await task({ title: 'Nodes page tweaks' });
    const d = await call('POST', L, {
      name: 'Clash',
      tasks: [clash.key],
      owned_paths: [`${pages}/NodesPage.tsx`],
      justification: why,
    });
    expect(d.status).toBe(409);
    expect(d.body.error?.details).toMatchObject({ reason: 'lane_overlap' });
  });

  it('refuses a preferred node that does not exist; a stored one that is gone does not block other changes (VM-2539)', async () => {
    const work = await task({ title: 'Work' });
    const body = { name: 'N', tasks: [work.key], owned_paths: ['n/**'], justification: why };
    const typo = await call('POST', L, { ...body, node: 'pi5-mastr' });
    expect(typo.status).toBe(400);
    expect(typo.body.error).toMatchObject({
      code: 'validation_failed',
      details: [{ path: 'body.node', message: 'no node named pi5-mastr' }],
    });
    const node = mdb.repos.nodes.create({ name: 'pi5-master', url: 'http://pi', arch: 'arm64' } as never);
    const made = await call('POST', L, { ...body, node: node.id });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.node).toBe('pi5-master');
    const url = `${L}/${made.body.key}`;
    expect((await call('PATCH', url, { node: 'pi5' })).status).toBe(400);
    mdb.repos.nodes.delete(node.id);
    const edit = await call('PATCH', url, { name: 'N2', node: 'pi5-master' });
    expect(edit.body).toMatchObject({ name: 'N2', node: 'pi5-master' });
    expect((await call('PATCH', url, { node: null })).body.node).toBeNull();
    expect((await call('POST', `${url}/close`, {})).status).toBe(200);
  });

  it('refuses overlapping owned paths, shared tasks and unfinished dependencies across lanes', async () => {
    const ui = await task({ title: 'UI', labels: ['web'] });
    const api = await task({ title: 'API' });
    const dep = await task({ title: 'needs the API', depends_on: [api.id] });
    const a = await call('POST', L, {
      name: 'API',
      tasks: [api.key],
      owned_paths: ['packages/master/**'],
      justification: why,
    });
    expect(a.status).toBe(201);

    const paths = await call('POST', L, {
      name: 'Web',
      tasks: [ui.key],
      owned_paths: ['packages/**'],
      justification: why,
    });
    expect(paths.status).toBe(409);
    expect(paths.body.error?.details).toMatchObject({ reason: 'lane_overlap', lane: 'A' });

    const shared = await call('POST', L, { name: 'X', tasks: [api.key], owned_paths: ['x/**'], justification: why });
    expect(shared.status).toBe(409);
    expect(shared.body.error?.details).toMatchObject({ reason: 'lane_overlap', tasks: [api.key] });

    const deps = await call('POST', L, { name: 'Dep', tasks: [dep.key], owned_paths: ['docs/**'], justification: why });
    expect(deps.status).toBe(409);
    expect(deps.body.error?.details).toMatchObject({ reason: 'lane_dependency', lane: 'A' });

    // A filter lane with disjoint paths is fine; its set follows the label.
    const web = await call('POST', L, {
      name: 'Web',
      filter: { labels: ['web'] },
      owned_paths: ['packages/web/**'],
      justification: why,
    });
    expect(web.status, JSON.stringify(web.body)).toBe(201);
    expect(web.body.tasks.map((x) => x.key)).toEqual([ui.key]);
    const later = await task({ title: 'more UI', labels: ['web'] });
    expect((await call('GET', `${L}/B`)).body.tasks.map((x) => x.key)).toEqual([ui.key, later.key]);

    // PATCH runs the same checks (against the other lanes only).
    const grow = await call('PATCH', `${L}/B`, { owned_paths: ['packages/master/src/**'] });
    expect(grow.status).toBe(409);
    expect((await call('PATCH', `${L}/B`, { owned_paths: ['packages/web/**', 'docs/DESIGN.md'] })).status).toBe(200);
  });

  it('validates the task set and the justification', async () => {
    const done = await task({ title: 'old' });
    await call('POST', `/tasks/${done.id}/done`, {}, owner);
    const none = await call('POST', L, { name: 'x', tasks: ['NOPE-1'], owned_paths: ['x/**'], justification: why });
    expect(none.status).toBe(400);
    const finished = await call('POST', L, { name: 'x', tasks: [done.key], owned_paths: ['x/**'], justification: why });
    expect(finished.status).toBe(400);
    const empty = await call('POST', L, {
      name: 'x',
      filter: { labels: ['nothing'] },
      owned_paths: ['x/**'],
      justification: why,
    });
    expect(empty.status).toBe(400);
    const t = await task({ title: 't' });
    expect(
      (await call('POST', L, { name: 'x', tasks: [t.key], owned_paths: ['x/**'], justification: 'ok' })).status,
    ).toBe(400);
    expect(
      (await call('POST', L, { name: 'x', tasks: [t.key], owned_paths: ['/etc/**'], justification: why })).status,
    ).toBe(400);
    expect(
      (await call('POST', L, { name: 'x', tasks: [t.key], owned_paths: ['../x'], justification: why })).status,
    ).toBe(400);
  });
});

describe('lifecycle', () => {
  beforeEach(() => allowLanes(2));

  it('an open lane without open tasks keeps its name, model, node and paths editable; a new empty set is refused (VM-2079)', async () => {
    const t = await task({ title: 'audio', labels: ['audio'] });
    await call('POST', L, {
      name: 'Audio',
      filter: { labels: ['audio'] },
      owned_paths: ['audio/**'],
      justification: why,
    });
    // The filter matches nothing open any more (the label moved), the lane stays open and idle.
    expect((await call('PATCH', `/tasks/${t.id}`, { labels: [] }, owner)).status).toBe(200);
    expect((await call('GET', `${L}/A`)).body).toMatchObject({ status: 'open' });
    const renamed = await call('PATCH', `${L}/A`, {
      name: 'Audio output',
      model: 'claude-opus-5-5',
      owned_paths: ['audio/**', 'sound/**'],
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Audio output', model: 'claude-opus-5-5' });
    const refilter = await call('PATCH', `${L}/A`, { filter: { labels: ['nothing'] } });
    expect(refilter.status).toBe(400);
    expect(JSON.stringify(refilter.body)).toContain('no open tasks');
  });

  it('keeps the justification in history (no decision), closes by hand and on its own when the set is finished', async () => {
    const a = await task({ title: 'a' });
    const b = await task({ title: 'b' });
    const opened = (
      await call('POST', L, { name: 'A', tasks: [a.key, b.key], owned_paths: ['a/**'], justification: why })
    ).body;
    // VM-1595: open, change and close write no memory; the justification is on the lane and in its events.
    expect(opened.decision_id).toBeNull();
    const openedEvents = mdb.repos.events.list({ types: ['lane.opened'], limit: 5 });
    expect(openedEvents).toHaveLength(1);
    expect(openedEvents[0]?.data).toMatchObject({ justification: why });
    const why2 = 'the web UI moved to its own package, still no shared files';
    expect((await call('PATCH', `${L}/A`, { justification: why2 })).body).toMatchObject({ justification: why2 });
    expect(mdb.repos.events.list({ types: ['lane.updated'], limit: 5 })[0]?.data).toMatchObject({
      fields: ['justification'],
      justification: why2,
    });

    await call('POST', `/tasks/${a.id}/done`, {}, owner);
    expect((await call('GET', `${L}/A`)).body).toMatchObject({
      status: 'open',
      progress: { total: 2, done: 1, open: 1 },
    });
    await call('POST', `/tasks/${b.id}/cancel`, {}, owner);
    const closed = (await call('GET', `${L}/A`)).body;
    expect(closed).toMatchObject({ status: 'closed', closed_reason: 'every task of the lane is finished' });
    expect(mdb.repos.events.list({ types: ['lane.closed'], limit: 5 })[0]?.data).toMatchObject({
      key: 'A',
      auto: true,
    });

    // Closed lanes free the limit; keys are not reused; manual close with a reason.
    const c = await task({ title: 'c' });
    const second = (await call('POST', L, { name: 'C', tasks: [c.key], owned_paths: ['a/**'], justification: why }))
      .body;
    expect(second.key).toBe('B');
    const shut = await call('POST', `${L}/b/close`, { reason: 'merged into the main stream' }, owner);
    expect(shut.body).toMatchObject({ status: 'closed', closed_reason: 'merged into the main stream' });
    expect((await call('PATCH', `${L}/B`, { name: 'again' })).status).toBe(409);
    const listed = await call<{ items: LaneView[] }>('GET', `${L}?filter[status]=closed`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const list = listed.body.items;
    expect(list.map((l) => l.key)).toEqual(['A', 'B']);
    expect(mdb.repos.memory.list(project.id)).toEqual([]);
  });

  it('workshops have no lanes', async () => {
    mdb.repos.projects.update(project.id, { kind: 'workshop' });
    const t = await task({ title: 't' });
    const res = await call('POST', L, { name: 'x', tasks: [t.key], owned_paths: ['x/**'], justification: why });
    expect(res.status).toBe(409);
    expect(res.body.error?.details).toMatchObject({ reason: 'workshop' });
  });
});

describe('subtasks, lane task lists and idle reasons (VM-505)', () => {
  beforeEach(() => allowLanes(3));

  const runIn = (lane: string | null) => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      lane_id: lane,
    } as never);
    return tokens.create({ scope: `run:${run.id}` }).secret;
  };
  const next = async (bearer: string) =>
    (await call<{ task: Task | null; reason?: string }>('GET', '/projects/demo/tasks/next', undefined, bearer)).body;

  it('tasks/next?lane= previews a lane; a run may name only its own lane (VM-810)', async () => {
    const work = await task({ title: 'lane work' });
    await task({ title: 'main work' });
    const lane = (await call('POST', L, { name: 'Q', tasks: [work.key], owned_paths: ['q/**'], justification: why }))
      .body;
    const peek = async (bearer: string, q: string) =>
      call<{ task: Task | null }>('GET', `/projects/demo/tasks/next?${q}`, undefined, bearer);
    const mine = runIn(lane.id);
    expect((await peek(mine, 'lane=a')).body.task?.key).toBe(work.key);
    const other = await peek(runIn(null), `lane=${lane.id}`);
    expect(other.status).toBe(403);
    expect((await peek(mine, 'lane=nope')).status).toBe(404);
  });

  it('subtasks of a lane task (existing and created later) belong to the lane, not to the main stream', async () => {
    const parent = await task({ title: 'parent' });
    const early = await task({ title: 'early subtask', parent_id: parent.key });
    const main = await task({ title: 'main work' });
    const lane = (await call('POST', L, { name: 'P', tasks: [parent.key], owned_paths: ['p/**'], justification: why }))
      .body;
    const late = await task({ title: 'late subtask', parent_id: early.key });
    const view = (await call('GET', `${L}/A`)).body;
    expect(view.tasks.map((t) => t.key).sort()).toEqual([parent.key, early.key, late.key].sort());
    expect(view.idle_reason).toBeUndefined();
    // The lane run gets the deepest open subtask; the main stream never sees the lane's subtasks.
    expect((await next(runIn(lane.id))).task?.key).toBe(late.key);
    const mainRun = runIn(null);
    expect((await next(mainRun)).task?.key).toBe(main.key);
    await call('POST', `/tasks/${main.id}/cancel`, {}, owner);
    const none = await next(mainRun);
    expect(none.task).toBeNull();
    expect(none.reason).toBe('no ready dev task in the main stream (nothing open)');
  });

  it('an idle lane says why; vibem next names the waiting dependency', async () => {
    const blocker = await task({ title: 'owner check' });
    await call('PATCH', `/tasks/${blocker.id}`, { status: 'waiting', reason: 'waits for the owner check' }, owner);
    const work = await task({ title: 'needs the check', depends_on: [blocker.key] });
    const lane = (await call('POST', L, { name: 'W', tasks: [work.key], owned_paths: ['w/**'], justification: why }))
      .body;
    const reason = `no actionable dev task in this lane: ${work.key} waits for ${blocker.key} (waiting)`;
    expect(lane.idle_reason).toBe(reason);
    expect(await next(runIn(lane.id))).toMatchObject({ task: null, reason });
    // A dependency in review whose run is still working: its branch is not merged yet (VM-923).
    mdb.repos.tasks.update(blocker.id, { status: 'review' });
    const worker = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [blocker.id],
    } as never);
    expect((await call('GET', `${L}/A`)).body.idle_reason).toBe(
      `no actionable dev task in this lane: ${work.key} waits for ${blocker.key} (review, waiting for its merge: ` +
        `its run ${worker.id} is still running; its work is merged when the run ends)`,
    );
    // A paused lane says paused, not idle.
    mdb.repos.lanes.update(lane.id, {
      paused: { reason: 'merge conflict', task_id: null, at: new Date().toISOString() },
    });
    expect((await call('GET', `${L}/A`)).body.idle_reason).toBeUndefined();
  });

  it('lane set --task keeps the done tasks already in the lane; a done task new to the lane is skipped (VM-810)', async () => {
    const a = await task({ title: 'a' });
    const b = await task({ title: 'b' });
    const c = await task({ title: 'c' });
    const other = await task({ title: 'other' });
    await call('POST', L, { name: 'S', tasks: [a.key, b.key], owned_paths: ['s/**'], justification: why });
    await call('POST', `/tasks/${a.id}/done`, {}, owner);
    const set = await call('PATCH', `${L}/A`, { tasks: [a.key, b.key, c.key] });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.tasks.map((t) => t.key)).toEqual([a.key, b.key, c.key]);
    await call('POST', `/tasks/${other.id}/done`, {}, owner);
    const skipped = await call('PATCH', `${L}/A`, { tasks: [a.key, b.key, c.key, other.key] });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
    expect(skipped.body.tasks.map((t) => t.key)).toEqual([a.key, b.key, c.key]);
    expect(skipped.body.skipped).toEqual([{ task: other.key, status: 'done' }]);
    // add_tasks too; without anything skipped the answer has no `skipped`.
    const d = await task({ title: 'd' });
    const added = await call('PATCH', `${L}/A`, { add_tasks: { tasks: [other.key, d.key] } });
    expect(added.body.tasks.map((t) => t.key)).toEqual([a.key, b.key, c.key, d.key]);
    expect(added.body.skipped).toEqual([{ task: other.key, status: 'done' }]);
    expect((await call('PATCH', `${L}/A`, { remove_tasks: [d.key] })).body.skipped).toBeUndefined();
  });
});

describe('ordered lanes (VM-863)', () => {
  beforeEach(() => allowLanes(3));

  const runIn = (lane: string | null, taskIds: string[] = []) => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      lane_id: lane,
      task_ids: taskIds,
    } as never);
    return { run, token: tokens.create({ scope: `run:${run.id}` }).secret };
  };
  const next = async (lane: string) =>
    (
      await call<{ task: Task | null; reason?: string }>(
        'GET',
        '/projects/demo/tasks/next',
        undefined,
        runIn(lane).token,
      )
    ).body;
  const keys = (v: LaneView) => v.tasks.map((t) => t.key);
  const setStatus = (t: Task, status: Task['status']) => mdb.repos.tasks.update(t.id, { status } as never);

  it('opens ordered with an explicit order; move, insert, remove and switching an existing lane work', async () => {
    // Priorities say a, b, c; the order says c, a, b.
    const a = await task({ title: 'a', priority: 1 });
    const b = await task({ title: 'b', priority: 2 });
    const c = await task({ title: 'c', priority: 3 });
    const d = await task({ title: 'd' });
    const e = await task({ title: 'e' });
    const opened = await call('POST', L, {
      name: 'Ordered',
      tasks: [c.key, a.key, b.key],
      ordered: true,
      owned_paths: ['o/**'],
      justification: why,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body).toMatchObject({ ordered: true, order_policy: 'stop', wait_for_merge: false });
    expect(keys(opened.body)).toEqual([c.key, a.key, b.key]);
    expect((await next(opened.body.id)).task?.key).toBe(c.key);

    const moved = await call('PATCH', `${L}/A`, { move: { task: b.key, before: c.key } });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(keys(moved.body)).toEqual([b.key, c.key, a.key]);
    expect((await next(opened.body.id)).task?.key).toBe(b.key);
    expect(keys((await call('PATCH', `${L}/A`, { move: { task: b.key, after: a.key } })).body)).toEqual([
      c.key,
      a.key,
      b.key,
    ]);
    const added = await call('PATCH', `${L}/A`, { add_tasks: { tasks: [d.key], after: c.key } });
    expect(keys(added.body)).toEqual([c.key, d.key, a.key, b.key]);
    expect(keys((await call('PATCH', `${L}/A`, { add_tasks: { tasks: [e.key] } })).body)).toEqual([
      c.key,
      d.key,
      a.key,
      b.key,
      e.key,
    ]);
    const removed = await call('PATCH', `${L}/A`, { remove_tasks: [c.key, e.key] });
    expect(keys(removed.body)).toEqual([d.key, a.key, b.key]);
    expect((await next(opened.body.id)).task?.key).toBe(d.key);
    // Positions must name tasks of the list; move needs one of before/after.
    expect((await call('PATCH', `${L}/A`, { move: { task: a.key, before: c.key } })).status).toBe(400);
    expect((await call('PATCH', `${L}/A`, { move: { task: a.key } })).status).toBe(400);
    expect((await call('PATCH', `${L}/A`, { remove_tasks: [c.key] })).status).toBe(400);
    expect((await call('PATCH', `${L}/A`, { add_tasks: { tasks: [c.key], before: a.key, after: b.key } })).status).toBe(
      400,
    );
    // Unordered again: priority decides (a is P1).
    const unordered = await call('PATCH', `${L}/A`, { ordered: false });
    expect(unordered.body.ordered).toBe(false);
    expect((await next(opened.body.id)).task?.key).toBe(a.key);

    // An existing unordered lane switches to ordered with a new order.
    const x = await task({ title: 'x', priority: 1 });
    const y = await task({ title: 'y', priority: 3 });
    const lane = (
      await call('POST', L, { name: 'Plain', tasks: [x.key, y.key], owned_paths: ['p/**'], justification: why })
    ).body;
    expect((await next(lane.id)).task?.key).toBe(x.key);
    const switched = await call('PATCH', `${L}/B`, { ordered: true, tasks: [y.key, x.key], order_policy: 'skip' });
    expect(switched.body).toMatchObject({ ordered: true, order_policy: 'skip' });
    expect((await next(lane.id)).task?.key).toBe(y.key);
    const events = mdb.repos.events.list({ project_id: project.id }).filter((ev) => ev.type === 'lane.updated');
    expect(events.find((ev) => (ev.data as { key: string }).key === 'B')?.data).toMatchObject({
      fields: ['task_ids', 'ordered', 'order_policy'],
    });
  });

  it('always the first unfinished task; stop waits on a held first task, skip passes it and comes back', async () => {
    const [a, b, c] = [await task({ title: 'a' }), await task({ title: 'b' }), await task({ title: 'c' })];
    const lane = (
      await call('POST', L, {
        name: 'Ordered',
        tasks: [a.key, b.key, c.key],
        ordered: true,
        owned_paths: ['o/**'],
        justification: why,
      })
    ).body;
    expect((await next(lane.id)).task?.key).toBe(a.key);
    // Review and test of a task do not hold the next one (no wait_for_merge).
    setStatus(a, 'review');
    expect((await next(lane.id)).task?.key).toBe(b.key);
    setStatus(a, 'done');
    for (const status of ['blocked', 'waiting', 'backlog'] as const) {
      setStatus(b, status);
      const stopped = await next(lane.id);
      expect(stopped.task, status).toBeNull();
      expect(stopped.reason).toBe(
        `no actionable dev task in this ordered lane (policy stop: the lane waits for it): ${b.key} is ${status}`,
      );
      expect((await call('GET', `${L}/A`)).body.idle_reason).toBe(stopped.reason);
    }
    // A first task held by its dependency stops the lane too.
    const dep = await task({ title: 'outside dep' });
    setStatus(dep, 'waiting');
    mdb.repos.tasks.update(b.id, { status: 'ready', depends_on: [dep.id] } as never);
    expect((await next(lane.id)).reason).toContain(`${b.key} waits for ${dep.key} (waiting)`);
    // skip: the next one goes, and the lane comes back to b once it can be taken.
    await call('PATCH', `${L}/A`, { order_policy: 'skip' });
    expect((await next(lane.id)).task?.key).toBe(c.key);
    mdb.repos.tasks.update(b.id, { depends_on: [] } as never);
    expect((await next(lane.id)).task?.key).toBe(b.key);
    setStatus(b, 'cancelled');
    setStatus(c, 'blocked');
    expect((await next(lane.id)).reason).toBe(
      `no actionable dev task in this ordered lane (policy skip): ${c.key} is blocked`,
    );
  });

  it.each([
    ['research', 'dev', 'research'],
    ['design', 'dev', 'design'],
    ['feature', 'research', 'dev'],
  ] as const)('a ready %s task keeps its place before a %s run of the lane (VM-2304)', async (type, kind, work) => {
    const own = kind === 'dev' ? {} : { type: kind };
    const first = await task({ title: 'first', ...own });
    const other = await task({ title: 'other kind', type });
    const last = await task({ title: 'last', ...own });
    const lane = (
      await call('POST', L, {
        name: 'Mixed',
        tasks: [first.key, other.key, last.key],
        ordered: true,
        owned_paths: ['o/**'],
        justification: why,
      })
    ).body;
    // The run did the lane's first task, which fixes its kind of work.
    const { token } = runIn(lane.id, [first.id]);
    setStatus(first, 'review');
    const ask = async () =>
      (await call<{ task: Task | null; reason?: string }>('GET', '/projects/demo/tasks/next', undefined, token)).body;
    const stopped = await ask();
    expect(stopped.task).toBeNull();
    expect(stopped.reason).toBe(
      `no actionable dev task in this ordered lane (policy stop: the lane waits for it): ${other.key} is ${work} work and this run does ${kind} work: another run of the lane takes it`,
    );
    // The lane's next run starts with it, so the lane is not stuck.
    expect((await next(lane.id)).task?.key).toBe(other.key);
    // Not ready, it says so as any other task does.
    setStatus(other, 'blocked');
    expect((await ask()).reason).toContain(`: ${other.key} is blocked`);
    setStatus(other, 'ready');
    await call('PATCH', `${L}/A`, { order_policy: 'skip' });
    expect((await ask()).task?.key).toBe(last.key);
  });

  it('a container takes its place through its subtasks; the main stream never sees ordered lane tasks', async () => {
    const parent = await task({ title: 'parent' });
    const tail = await task({ title: 'tail' });
    const main = await task({ title: 'main' });
    const sub1 = await task({ title: 'sub 1', parent_id: parent.key });
    const sub2 = await task({ title: 'sub 2', parent_id: parent.key });
    const lane = (
      await call('POST', L, {
        name: 'Ordered',
        tasks: [parent.key, tail.key],
        ordered: true,
        owned_paths: ['o/**'],
        justification: why,
      })
    ).body;
    expect(keys(lane)).toEqual([parent.key, sub1.key, sub2.key, tail.key]);
    expect((await next(lane.id)).task?.key).toBe(sub1.key);
    setStatus(sub1, 'done');
    expect((await next(lane.id)).task?.key).toBe(sub2.key);
    const mainNext = (
      await call<{ task: Task | null }>('GET', '/projects/demo/tasks/next', undefined, runIn(null).token)
    ).body;
    expect(mainNext.task?.key).toBe(main.key);
  });

  it('wait_for_merge holds the next task until the previous one is merged', async () => {
    const [a, b] = [await task({ title: 'a' }), await task({ title: 'b' })];
    const lane = (
      await call('POST', L, {
        name: 'Ordered',
        tasks: [a.key, b.key],
        ordered: true,
        wait_for_merge: true,
        order_policy: 'skip',
        owned_paths: ['o/**'],
        justification: why,
      })
    ).body;
    // a's run moved it to review and is still running: its branch is merged when it ends.
    const { run } = runIn(lane.id, [a.id]);
    // The merge check looks at recent runs by the wall clock (the test database has a fixed one).
    mdb.repos.runs.update(run.id, { created_at: new Date().toISOString() } as never);
    setStatus(a, 'review');
    const held = await next(lane.id);
    expect(held.task).toBeNull();
    expect(held.reason).toContain(`${a.key} is in review and not merged yet (wait_for_merge)`);
    expect(held.reason).toContain(`its run ${run.id} is still running`);
    mdb.repos.runs.update(run.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    expect((await next(lane.id)).task?.key).toBe(b.key);
    // Without wait_for_merge the review task never holds the lane.
    mdb.repos.runs.update(run.id, { status: 'running', ended_at: null } as never);
    expect((await next(lane.id)).task).toBeNull();
    await call('PATCH', `${L}/A`, { wait_for_merge: false });
    expect((await next(lane.id)).task?.key).toBe(b.key);
  });
});

describe("a task's lane (VM-1046)", () => {
  it('task show and create name the lane and position; a subtask joins after its parent; ?lane= filters', async () => {
    await allowLanes(2);
    const a = await task({ title: 'a' });
    const b = await task({ title: 'b' });
    const c = await task({ title: 'c' });
    const outside = await task({ title: 'outside' });
    const opened = await call('POST', L, {
      name: 'Scheduler',
      tasks: [a.key, b.key, c.key],
      ordered: true,
      owned_paths: ['s/**'],
      justification: why,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const shown = await call<Task>('GET', `/tasks/${b.key}`);
    expect(shown.body.lane).toEqual({
      id: opened.body.id,
      key: 'A',
      name: 'Scheduler',
      ordered: true,
      position: 2,
      total: 3,
    });
    expect((await call<Task>('GET', `/tasks/${outside.key}`)).body.lane).toBeUndefined();
    // A subtask filed by a run with --parent: in the lane right after its parent, said in the create answer.
    const sub = await call<Task>('POST', '/projects/demo/tasks', { title: 'b part', parent_id: b.key }, owner);
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    expect(sub.body.lane).toMatchObject({ key: 'A', ordered: true, position: 3, total: 4 });
    expect((await call<Task>('GET', `/tasks/${c.key}`)).body.lane).toMatchObject({ position: 4, total: 4 });
    const listed = await call<{ items: Task[] }>('GET', '/projects/demo/tasks?lane=a');
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((t) => t.key)).toEqual([a.key, b.key, c.key, sub.body.key]);
    expect((await call('GET', '/projects/demo/tasks?lane=Z')).status).toBe(404);
    // An unordered lane: no position.
    const d = await task({ title: 'd' });
    await call('POST', L, { name: 'Web', tasks: [d.key], owned_paths: ['w/**'], justification: why });
    expect((await call<Task>('GET', `/tasks/${d.key}`)).body.lane).toMatchObject({
      key: 'B',
      ordered: false,
      position: null,
      total: 1,
    });
  });
});
