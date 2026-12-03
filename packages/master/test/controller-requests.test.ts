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
import { ControllerRequests } from '../src/inbox/controller-requests.js';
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

async function call<T>(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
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
      },
      send: async (_p, text) => {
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
      'Request from dev run ABCDEF (inbox item 01M8ITEM000000000000000001): Raise VM-9 to P0',
    );
    expect(s.said[0]).toContain('vibem inbox answer 01M8ITEM000000000000000001 done');
    expect(s.notes).toEqual([]);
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
      inbox: { create: () => ({ id: 'I1', thread: [] }) as unknown as InboxItem, message: (i) => i },
      reload: (id) => ({ id, thread: [{ by: 'system', text: 'queued note', at: '' }] }) as unknown as InboxItem,
      send: async (_p, _t, _a, itemId) => {
        expect(itemId).toBe('I1');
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
