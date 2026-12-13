// "Finish and stop" (VM-1713, SPEC §17.19): the run is steered to finish its current task, takes no new one (409
// `finish_requested`), ends "finished on request"; past `finish_timeout_minutes` a soft stop; Cancel lifts it.
import { SOFT_STOP_MS, type Node, type Project, type Run, type Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { RunDispatcher, RunService } from '../src/runs/index.js';
import { checkFinishRequest } from '../src/tasks/deadline.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let node: Node;
let clock: number;
let steered: { run: string; text: string }[];
let stopped: { run: string; reason: string; kill: boolean }[];
let steerFails: boolean;

beforeEach(async () => {
  clock = Date.parse('2026-12-12T10:00:00.000Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  steered = [];
  stopped = [];
  steerFails = false;
  runs().setDispatcher({
    start: () => Promise.resolve(),
    stop: (run, reason, kill) => {
      stopped.push({ run: run.id, reason, kill: kill === true });
      return Promise.resolve(true);
    },
    steer: (run, text) => {
      if (steerFails) return Promise.reject(new Error('codex sessions take no live input'));
      steered.push({ run: run.id, text });
      return Promise.resolve();
    },
  } as RunDispatcher);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const runs = () => (app as unknown as { runs: RunService }).runs;
const get = (id: string) => mdb.repos.runs.get(id) as Run;

function task(title: string, status: Task['status'] = 'ready'): Task {
  return mdb.repos.tasks.create({ project_id: project.id, title, created_by: 'owner', status } as never) as Task;
}

function running(mode: Run['mode'] = 'dev', overrides?: object): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    ...overrides,
  } as never) as Run;
}

async function call(method: 'GET' | 'POST', url: string, bearer: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as { error?: { code: string; details?: unknown } } & Run };
}

describe('Finish and stop (VM-1713)', () => {
  it("the owner's request steers the run to finish its task, stamps it and refuses new tasks", async () => {
    const current = task('Current', 'in_progress');
    const other = task('Next one');
    const run = running('dev', { task_ids: [current.id] });
    const res = await call('POST', `/runs/${run.id}/stop`, owner, { finish: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('running');
    expect(steered).toEqual([
      {
        run: run.id,
        text: expect.stringContaining(
          `The owner asked you to stop after the current task: finish ${current.key} (tests`,
        ),
      },
    ]);
    expect(get(run.id).stamps.finish_request).toEqual({
      actor: 'owner',
      reason: 'requested by owner',
      task_key: current.key,
      at: '2026-12-12T10:00:00.000Z',
      until: '2026-12-12T10:30:00.000Z',
    });
    expect(stopped).toEqual([]);
    expect(mdb.repos.events.list({ type: 'run.steer', run_id: run.id } as never)[0]?.summary).toMatch(
      new RegExp(`finishing ${current.key}, stops after this task \\(requested by owner`),
    );
    expect(mdb.repos.runLog.list(run.id).map((e) => e.output)).toContainEqual(
      expect.stringContaining('Finish and stop requested by owner'),
    );
    // Asking again changes nothing.
    await call('POST', `/runs/${run.id}/stop`, owner, { finish: true });
    expect(steered).toHaveLength(1);

    // Its own task stays open: next hands it back while it is in progress.
    const secret = tokens.create({ scope: `run:${run.id}` }).secret;
    const own = await call('GET', `/projects/alpha/tasks/next?mode=dev`, secret);
    expect(own.status).toBe(200);
    expect((own.body as unknown as { task: Task }).task.id).toBe(current.id);
    // Once it is in review, no new task: next and start of a task it has not claimed answer 409.
    mdb.repos.tasks.update(current.id, { status: 'review' });
    const next = await call('GET', `/projects/alpha/tasks/next?mode=dev`, secret);
    expect(next.status).toBe(409);
    expect(next.body.error).toMatchObject({
      code: 'finish_requested',
      details: { requested_by: 'owner', task_key: current.key },
    });
    const start = await call('POST', `/tasks/${other.id}/start`, secret, {});
    expect(start.status).toBe(409);
    expect(start.body.error?.code).toBe('finish_requested');
    expect(() => checkFinishRequest(get(run.id), current.id)).not.toThrow();
  });

  it('a controller may ask too; kill and finish exclude each other; chats and ended runs are refused', async () => {
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const run = running('test');
    const res = await call('POST', `/runs/${run.id}/stop`, ctl, { finish: true });
    expect(res.status).toBe(200);
    // Not a soft stop: the controller's "finish" is the graceful kind.
    expect(get(run.id).stamps.soft_stop).toBeUndefined();
    expect(get(run.id).stamps.finish_request).toMatchObject({
      actor: `controller:${project.id}`,
      reason: 'requested by project controller',
      task_key: null,
    });
    expect((await call('POST', `/runs/${running().id}/stop`, owner, { finish: true, kill: true })).status).toBe(400);
    const chat = await call('POST', `/runs/${running('chat').id}/stop`, owner, { finish: true });
    expect(chat.status).toBe(409);
    const queued = await call('POST', `/runs/${running('dev', { status: 'queued' }).id}/stop`, owner, { finish: true });
    expect(queued.status).toBe(409);
  });

  it('a session without live input is stamped all the same (delivered: false)', async () => {
    steerFails = true;
    const run = running();
    await runs().requestFinish(run, 'owner');
    expect(get(run.id).stamps.finish_request).toMatchObject({ delivered: false });
    expect(mdb.repos.events.list({ type: 'run.steer', run_id: run.id } as never)[0]?.summary).toMatch(
      /the steer was not delivered/,
    );
  });

  it('a request of the master (node update) says so in the steer and the stamp', async () => {
    const run = running('merge');
    await runs().requestFinish(run, 'system', 'requested for the update of node pi');
    expect(steered[0]?.text).toMatch(
      /^\[VibeMachine\] The master asked you to stop after the current task: finish the task/,
    );
    expect(get(run.id).stamps.finish_request).toMatchObject({
      actor: 'system',
      reason: 'requested for the update of node pi',
    });
    await runs().cancelFinish(get(run.id), 'owner');
    expect(steered[1]?.text).toContain('Carry on: the owner cancelled the request');
  });

  it('past finish_timeout_minutes it falls back to the soft stop, then the hard stop', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { modes: { dev: { finish_timeout_minutes: 10 } } } });
    const run = running();
    await runs().requestFinish(run, 'owner');
    expect(get(run.id).stamps.finish_request?.until).toBe('2026-12-12T10:10:00.000Z');
    clock += 10 * 60_000 - 1000;
    await runs().finishSoftStops();
    expect(get(run.id).stamps.soft_stop).toBeUndefined();
    clock += 1000;
    await runs().finishSoftStops();
    expect(get(run.id).stamps.soft_stop).toMatchObject({
      kind: 'finish',
      actor: 'owner',
      reason: 'finish and stop requested by owner: not finished after 10 min',
    });
    expect(steered.at(-1)?.text).toContain('Stop now (finish and stop requested by owner: not finished after 10 min)');
    expect(mdb.repos.runLog.list(run.id).map((e) => e.output)).toContainEqual(
      expect.stringContaining('Finish and stop: still running after 10 min; soft stop'),
    );
    expect(stopped).toEqual([]);
    clock += SOFT_STOP_MS;
    await runs().finishSoftStops();
    expect(stopped).toEqual([
      { run: run.id, reason: 'finish and stop requested by owner: not finished after 10 min', kill: false },
    ]);
  });

  it('Cancel lifts the request: the run is told to carry on and takes tasks again', async () => {
    const run = running();
    const secret = tokens.create({ scope: `run:${run.id}` }).secret;
    await call('POST', `/runs/${run.id}/stop`, owner, { finish: true });
    const res = await call('POST', `/runs/${run.id}/stop`, owner, { cancel_finish: true });
    expect(res.status).toBe(200);
    expect(get(run.id).stamps.finish_request).toBeUndefined();
    expect(steered.at(-1)?.text).toContain('Carry on: the owner cancelled the request');
    const next = await call('GET', `/projects/alpha/tasks/next?mode=dev`, secret);
    expect(next.body.error?.code).not.toBe('finish_requested');
    // The timeout is gone with it.
    clock += 60 * 60_000;
    await runs().finishSoftStops();
    expect(get(run.id).stamps.soft_stop).toBeUndefined();
    // Nothing to cancel any more.
    expect((await call('POST', `/runs/${run.id}/stop`, owner, { cancel_finish: true })).status).toBe(409);
  });

  it('the end releases the tasks it held but did not finish; a split parent stays as it is', async () => {
    const reviewed = task('Done one', 'review');
    const held = task('Held', 'in_progress');
    const parent = task('Parent', 'backlog');
    const run = running('dev', { task_ids: [reviewed.id, held.id, parent.id] });
    await runs().requestFinish(run, 'owner');
    runs().end(get(run.id), 'succeeded', 'finished on request', 'node:pi');
    expect(mdb.repos.tasks.get(reviewed.id)?.status).toBe('review');
    expect(mdb.repos.tasks.get(held.id)?.status).toBe('ready');
    expect(mdb.repos.tasks.get(parent.id)?.status).toBe('backlog');
  });

  it('a node drain with finish=1 asks each running task run on it to finish and stop', async () => {
    const a = running('dev');
    const b = running('research');
    const chat = running('chat');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/nodes/${node.id}/drain?finish=1`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'draining' });
    expect(get(a.id).stamps.finish_request).toMatchObject({ reason: 'requested by owner (node drain)' });
    expect(get(b.id).stamps.finish_request).toBeDefined();
    expect(get(chat.id).stamps.finish_request).toBeUndefined();
    expect(steered.map((s) => s.run).sort()).toEqual([a.id, b.id].sort());
  });
});
