// Run → controller requests (task VM-244): a run asks the project controller for an action it cannot do; the request
// is an inbox item linked to the run and its tasks, sent to the controller (or left to the owner when it cannot take
// it). Run tokens file requests only for their own run; owners and controllers have their own ways.
import type { ControllerRequestResult, InboxItem, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { ControllerRequests, alreadyPlaced } from '../src/inbox/controller-requests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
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
  project = (await call<Project>('POST', '/projects', { name: 'Req', slug: 'req' }, owner)).body;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

function devRun(): { run: Run; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }) as Run;
  return { run, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

describe('run → controller requests (task VM-244)', () => {
  it('a run files a request for its own run: an inbox item linked to the run and the task, never auto-resolved', async () => {
    const task = (await call<Task>('POST', '/projects/req/tasks', { title: 'Duplicate of VM-78' }, owner)).body;
    const { run, token } = devRun();
    const res = await call<ControllerRequestResult>(
      'POST',
      `/runs/${run.id}/controller-request`,
      {
        summary: `Cancel ${task.key}: VM-78 covers it`,
        details: 'Same acceptance.',
        action: 'cancel_task',
        task_ids: [task.key],
      },
      token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const item = mdb.repos.inbox.get(res.body.item.id) as InboxItem;
    expect(item).toMatchObject({
      project_id: project.id,
      type: 'question',
      title: `Run request: Cancel ${task.key}: VM-78 covers it`,
      run_id: run.id,
      task_ids: [task.id],
      auto_resolve_at: null,
      status: 'open',
      created_by: `run:${run.id}`,
    });
    expect(item.options.map((o) => o.key)).toEqual(['done', 'declined']);
    expect(item.context).toContain('Same acceptance.');
    expect(item.context).toMatch(/Requested by dev run \w{6} \(cancel a task\)/);
    // No node has joined this master: no controller session can start, so the item stays with the owner and says
    // why (the controller path is covered below with a fake session).
    expect(res.body).toMatchObject({ routed_to: 'owner', controller_run_id: null });
    expect(res.body.reason).toMatch(/no nodes/);
    expect(item.thread.at(-1)?.text).toMatch(/^Not sent to the project controller: no nodes.*Owner: please decide\.$/);
  });

  it("refuses another run's id, owner tokens and tasks of other projects", async () => {
    const a = devRun();
    const b = devRun();
    const body = { summary: 'Merge the release branch' };
    expect((await call('POST', `/runs/${b.run.id}/controller-request`, body, a.token)).status).toBe(403);
    expect((await call('POST', `/runs/${a.run.id}/controller-request`, body, owner)).status).toBe(403);
    await call('POST', '/projects', { name: 'Other', slug: 'other' }, owner);
    const foreign = (await call<Task>('POST', '/projects/other/tasks', { title: 'Theirs' }, owner)).body;
    const res = await call(
      'POST',
      `/runs/${a.run.id}/controller-request`,
      { ...body, task_ids: [foreign.key] },
      a.token,
    );
    expect(res.status).toBe(400);
    expect(mdb.repos.inbox.list({ project_id: project.id })).toHaveLength(0);
  });
});

describe('request causes (task VM-888)', () => {
  const file = (token: string, runId: string, body: object) =>
    call<ControllerRequestResult>('POST', `/runs/${runId}/controller-request`, body, token);

  it('stores the cause on the item, says it in the context, and a request without one is other', async () => {
    const { run, token } = devRun();
    const a = await file(token, run.id, { summary: 'Let runs cancel owner duplicates', cause: 'missing_right' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.item.cause).toBe('missing_right');
    const stored = mdb.repos.inbox.get(a.body.item.id) as InboxItem;
    expect(stored.cause).toBe('missing_right');
    expect(stored.context).toMatch(/Requested by dev run \w{6}, cause: missing right\./);
    const b = await file(token, run.id, { summary: 'Merge the release branch' });
    expect(b.body.item.cause).toBe('other');
    const bad = await file(token, run.id, { summary: 'x', cause: 'because' });
    expect(bad.status).toBe(400);
  });

  it('GET /inbox filters by cause (?cause= and filter[cause]=a,b); POST /inbox cannot set one', async () => {
    const { run, token } = devRun();
    await file(token, run.id, { summary: 'Fix the git proxy', cause: 'platform' });
    await file(token, run.id, { summary: 'Pick a scope', cause: 'decision' });
    await file(token, run.id, { summary: 'Raise max_tasks', cause: 'config' });
    const asked = await call<InboxItem>(
      'POST',
      '/inbox',
      { type: 'question', project_id: project.id, title: 'Plain question', cause: 'platform' },
      owner,
    );
    expect(asked.status).toBe(201);
    expect(mdb.repos.inbox.get(asked.body.id)?.cause ?? null).toBeNull();
    const titles = async (q: string) =>
      (await call<{ items: InboxItem[] }>('GET', `/inbox?${q}`, undefined, owner)).body.items.map((i) => i.title);
    expect(await titles('cause=platform')).toEqual(['Run request: Fix the git proxy']);
    expect((await titles(`filter[cause]=${encodeURIComponent('decision,config')}`)).sort()).toEqual([
      'Run request: Pick a scope',
      'Run request: Raise max_tasks',
    ]);
    expect((await call('GET', '/inbox?cause=bogus', undefined, owner)).status).toBe(400);
  });
});

describe('ControllerRequests routing (task VM-244)', () => {
  const setup = (say: (text: string) => Promise<{ id: string }>) => {
    const created: InboxItem[] = [];
    const said: string[] = [];
    const notes: string[] = [];
    const item = { id: '01M8ITEM000000000000000001', thread: [] } as unknown as InboxItem;
    const svc = new ControllerRequests({
      inbox: {
        create: (input) => {
          created.push(input as never);
          return item;
        },
        message: (i, text) => {
          notes.push(text);
          return { ...i, thread: [{ by: 'system', text, at: '' }] };
        },
        handBack: (i) => i,
      },
      send: async (_p, { text }) => {
        said.push(text);
        return { run: (await say(text)) as Run, queued: null };
      },
    });
    const run = { id: '01M8RUN00000000000000ABCDEF', mode: 'dev', project_id: 'P1' } as Run;
    const proj = { id: 'P1' } as Project;
    const who = { kind: 'run', actor: `run:${run.id}`, runId: run.id } as never;
    return { svc, run, proj, who, created, said, notes };
  };

  it('sends the controller the item id and how to answer it; the controller session is returned', async () => {
    const s = setup(async () => ({ id: '01M8CTRL000000000000000001' }));
    const r = await s.svc.request(s.proj, s.run, { summary: 'Raise VM-9 to P0', action: 'reprioritise' }, null, s.who);
    expect(r).toMatchObject({ routed_to: 'controller', controller_run_id: '01M8CTRL000000000000000001', reason: null });
    expect(s.said[0]).toContain(
      'Request from dev run ABCDEF (inbox item 01M8ITEM000000000000000001, cause: other): Raise VM-9 to P0',
    );
    expect(s.said[0]).toContain('vibem inbox answer 01M8ITEM000000000000000001 done');
    expect(s.notes).toEqual([]);
  });

  it('passes the cause to the stored item and the controller message (task VM-888)', async () => {
    let stored: unknown;
    const svc = new ControllerRequests({
      inbox: {
        create: (_input, _g, _w, extra) => {
          stored = extra;
          return { id: 'I1', thread: [] } as unknown as InboxItem;
        },
        message: (i) => i,
        handBack: (i) => i,
      },
      send: async (_p, { text }) => {
        expect(text).toContain('(inbox item I1, cause: platform)');
        return { run: { id: 'C1' } as Run, queued: null };
      },
    });
    const run = { id: '01M8RUN00000000000000ABCDEF', mode: 'dev', project_id: 'P1' } as Run;
    await svc.request({ id: 'P1' } as Project, run, { summary: 'Proxy bug', cause: 'platform' }, null, {
      kind: 'run',
      actor: 'run:x',
      runId: run.id,
    } as never);
    expect(stored).toEqual({ cause: 'platform', handled_by: 'controller:P1' });
  });

  it('a controller that cannot take it leaves the item with the owner, saying why', async () => {
    const s = setup(async () => {
      throw new Error('no node can start the controller session');
    });
    const r = await s.svc.request(s.proj, s.run, { summary: 'Change max_tasks to 5', action: 'settings' }, null, s.who);
    expect(r).toMatchObject({
      routed_to: 'owner',
      controller_run_id: null,
      reason: 'no node can start the controller session',
    });
    expect(s.notes[0]).toBe(
      'Not sent to the project controller: no node can start the controller session. Owner: please decide.',
    );
  });

  it('a controller at its usage limit: the request is queued, not handed to the owner (task VM-645)', async () => {
    const s = setup(async () => ({ id: 'X' }));
    const svc = new ControllerRequests({
      inbox: {
        create: () => ({ id: 'I1', thread: [] }) as unknown as InboxItem,
        message: (i) => i,
        handBack: (i) => i,
      },
      reload: (id) => ({ id, thread: [{ by: 'system', text: 'queued note', at: '' }] }) as unknown as InboxItem,
      send: async (_p, { inbox_item_id }) => {
        expect(inbox_item_id).toBe('I1');
        return {
          run: { id: '01M8CTRL000000000000000001' } as Run,
          queued: {
            until: '2026-12-03T17:00:00.000Z',
            reason: 'account a is at its usage limit',
            note: 'Controller is at its usage limit until 17:00 Z; queued.',
            count: 1,
          },
        };
      },
    });
    const r = await svc.request(s.proj, s.run, { summary: 'Merge it', action: 'merge' }, null, s.who);
    expect(r).toMatchObject({
      routed_to: 'controller_queued',
      controller_run_id: '01M8CTRL000000000000000001',
      reason: 'Controller is at its usage limit until 17:00 Z; queued.',
      queued_until: '2026-12-03T17:00:00.000Z',
    });
    expect(r.item.thread.at(-1)?.text).toBe('queued note');
  });
});

describe('lane placement requests (VM-1046)', () => {
  it('a request to place tasks already in the named lane is refused without an inbox item; others go through', async () => {
    await call('PATCH', '/projects/req/config', { workflow: { mode: 'parallel', max_dev_runs: 2 } }, owner);
    const a = (await call<Task>('POST', '/projects/req/tasks', { title: 'a' }, owner)).body;
    const b = (await call<Task>('POST', '/projects/req/tasks', { title: 'b' }, owner)).body;
    const c = (await call<Task>('POST', '/projects/req/tasks', { title: 'c' }, owner)).body;
    const lane = await call(
      'POST',
      '/projects/req/lanes',
      {
        name: 'Scheduler',
        tasks: [a.key, b.key],
        ordered: true,
        owned_paths: ['s/**'],
        justification: 'scheduler code shares no files and no task dependencies with the rest',
      },
      owner,
    );
    expect(lane.status, JSON.stringify(lane.body)).toBe(201);
    const { run, token } = devRun();
    const refused = await call<{ error: { code: string; message: string; details: { reason: string } } }>(
      'POST',
      `/runs/${run.id}/controller-request`,
      { summary: `Place ${a.key} and ${b.key} in lane A`, cause: 'other' },
      token,
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error.details.reason).toBe('already_in_lane');
    expect(refused.body.error.message).toMatch(
      new RegExp(
        `^already in lane A \\(Scheduler, ordered\\): ${a.key} \\(position 1 of 2\\), ${b.key} \\(position 2 of 2\\)`,
      ),
    );
    expect(refused.body.error.message).toMatch(/vibem task show <KEY>/);
    // Through --task too.
    const viaTask = await call(
      'POST',
      `/runs/${run.id}/controller-request`,
      { summary: 'Put it into lane a', task_ids: [b.key] },
      token,
    );
    expect(viaTask.status).toBe(409);
    expect(mdb.repos.inbox.list({ project_id: project.id })).toHaveLength(0);
    // A task outside the lane: a real request.
    const real = await call(
      'POST',
      `/runs/${run.id}/controller-request`,
      { summary: `Place ${a.key} and ${c.key} in lane A` },
      token,
    );
    expect(real.status, JSON.stringify(real.body)).toBe(201);
    expect(mdb.repos.inbox.list({ project_id: project.id })).toHaveLength(1);
  });

  it('only a plain placement into the lane the tasks are in is a no-op: moves out, between lanes and reorders go through', () => {
    const project = { id: 'p' } as Project;
    const laneOf = (_: Project, ref: string) => ({
      task_key: ref,
      lane: { id: '01M00000000000000000000000', key: 'A', name: 'Scheduler', ordered: true, position: 1, total: 2 },
    });
    const placed = (summary: string, details?: string) => alreadyPlaced(project, { summary, details }, laneOf);
    expect(placed('Place VM-1 in lane A')).toMatch(/^already in lane A/);
    expect(placed('Put VM-1 into the lane a')).toMatch(/^already in lane A/);
    expect(placed('Lanes', 'Add VM-1 to lane A')).toBeNull(); // the summary names no task key
    expect(placed('Move VM-1 from lane A to lane B')).toBeNull();
    expect(placed('Move VM-1 out of lane A into a new lane')).toBeNull();
    expect(placed('Remove VM-1 from lane A')).toBeNull();
    expect(placed('Move VM-1 to lane B')).toBeNull(); // another lane: a real request
    expect(placed('Move VM-1 to position 2 in lane A')).toBeNull();
    expect(placed('Move VM-1 after VM-2 in lane A')).toBeNull();
    expect(placed('Place VM-1 in lane A and VM-3 in lane B')).toBeNull();
    expect(placed('Lane A is slow, please look at VM-1')).toBeNull();
  });

  it('only the placement sentence alone is a no-op: reorders, negations and compound requests go through (VM-1139)', () => {
    const project = { id: 'p' } as Project;
    const laneOf = (_: Project, ref: string) => ({
      task_key: ref,
      lane: { id: '01M00000000000000000000000', key: 'A', name: 'Scheduler', ordered: true, position: 1, total: 2 },
    });
    const placed = (summary: string, details?: string) => alreadyPlaced(project, { summary, details }, laneOf);
    // Still no-ops: plain placements, lists, pronouns with task_ids, "back", trailing punctuation.
    for (const s of [
      'Place VM-1, VM-2 and VM-3 in lane A',
      'Please put VM-1 & VM-2 into the lane A.',
      'Move VM-1 back into lane A',
      'Add tasks VM-1, and VM-2 to lane A again',
    ])
      expect(placed(s), s).toMatch(/^already in lane A/);
    expect(alreadyPlaced(project, { summary: 'Put it into lane a', task_ids: ['VM-1'] }, laneOf)).toMatch(/^already/);
    // Real requests: reorders, negations, a second step, extra words.
    for (const s of [
      'Move VM-1 back into lane A behind VM-2',
      'Move VM-1 into lane A ahead of VM-2',
      'Put VM-1 in lane A above VM-2',
      'Put VM-1 in lane A below VM-2',
      'Place VM-1 in lane A, then start it',
      'Place VM-1 in lane A and start it',
      'Place VM-1 in lane A; also raise its priority',
      'Place VM-1 in lane A. Then cancel VM-3',
      'Please do not place VM-1 in lane A',
      "Don't put VM-1 into lane A",
      'Place VM-1 in lane A next to VM-2',
      'Keep VM-1 in lane A',
    ])
      expect(placed(s), s).toBeNull();
    // The details decide when the summary names no lane: the same rule.
    const viaDetails = (details: string) =>
      alreadyPlaced(project, { summary: 'Lane placement', details, task_ids: ['VM-1'] }, laneOf);
    expect(viaDetails('Place VM-1 in lane A')).toMatch(/^already in lane A/);
    expect(viaDetails('Place VM-1 in lane A, then start it')).toBeNull();
    // A placement in the summary with more in the details is a real request; the same placement again is not.
    const both = (summary: string, details: string) =>
      alreadyPlaced(project, { summary, details, task_ids: [] }, laneOf);
    expect(both('Place VM-1 in lane A', 'and then raise its priority to 0')).toBeNull();
    expect(both('Place VM-1 in lane A', 'It blocks the release; start it today.')).toBeNull();
    expect(both('Place VM-1 in lane A', 'Place VM-1 in lane A.')).toMatch(/^already in lane A/);
    expect(both('Place VM-1 in lane A', '   ')).toMatch(/^already in lane A/);
    // A placement in the details beside a summary asking for more is a real request too.
    const titled = (summary: string) =>
      alreadyPlaced(project, { summary, details: 'Place VM-1 in lane A', task_ids: ['VM-1'] }, laneOf);
    expect(titled('Start VM-1 now')).toBeNull();
    expect(titled('Raise the priority of VM-1')).toBeNull();
    expect(titled('VM-1: lane placement')).toMatch(/^already in lane A/);
    expect(titled('Placement of tasks')).toMatch(/^already in lane A/);
  });
});
