// Removing a node (DELETE /nodes/:id, VM-274) clears `node_id` of its runs, so nothing finds them by their node later:
// its active and kept runs end `lost` with the removal and their tasks go back to the queue (VM-2330).
import type { Node, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { RunService } from '../runs/index.js';
import { memoryDb } from '../../test/db.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let task: Task;
let run: Run;
let clock: number;
let owner: string;

beforeEach(async () => {
  // Only the interval timers are faked: every periodic pass of the master is a setInterval started on onReady.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  clock = Date.parse('2026-12-22T10:00:00.000Z');
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' } as never).secret;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  // It ran and sent heartbeats until now; then it went away (nothing is connected in this test).
  mdb.repos.nodes.setState(node.id, {
    status: 'ready',
    last_heartbeat: { at: new Date(clock).toISOString() },
  } as never);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  await app.ready();
  task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never) as Task;
  mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    task_ids: [task.id],
  } as never) as Run;
  run = mdb.repos.runs.update(created.id, { session_ref: 'S1', started_at: new Date(clock).toISOString() }) as Run;
});
afterEach(async () => {
  await app.close();
  mdb.close();
  vi.useRealTimers();
});

const removeNode = () =>
  app.inject({ method: 'DELETE', url: `/api/v1/nodes/${node.id}`, headers: { authorization: `Bearer ${owner}` } });
/** `hours` pass, then every periodic pass of the master runs for ten minutes. */
async function later(hours: number) {
  clock += hours * HOUR;
  for (let i = 0; i < 10; i++) {
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r));
  }
}
const state = () => ({
  run: (mdb.repos.runs.get(run.id) as Run).status,
  task: (mdb.repos.tasks.get(task.id) as Task).status,
});

it('control: the runs of an unreachable node that is not removed are lost, their tasks go back', async () => {
  await later(2);
  expect(state()).toEqual({ run: 'lost', task: 'ready' });
});

it('removing an offline node ends the runs that were live on it', async () => {
  const res = await removeNode();
  expect(res.statusCode, res.body).toBe(200);
  await later(48);
  expect(state()).toEqual({ run: 'lost', task: 'ready' });
});

it('removing a node ends the run kept there on a usage limit, its task goes back now', async () => {
  (app as unknown as { runs: RunService }).runs.idle(run, 'usage limit (weekly) — the session is kept', 'system', {
    limitKept: true,
  });
  const res = await removeNode();
  expect(res.statusCode, res.body).toBe(200);
  await later(2);
  expect(state().run).not.toBe('idle');
  expect(state().task).toBe('ready');
});

it('a sleeping chat stays asleep on removal: its next message starts a fresh session', async () => {
  const chat = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    node_id: node.id,
  } as never) as Run;
  mdb.repos.runs.update(chat.id, { session_ref: 'C1' });
  expect((await removeNode()).statusCode).toBe(200);
  expect(state()).toEqual({ run: 'lost', task: 'ready' });
  expect((mdb.repos.runs.get(run.id) as Run).reason).toMatch(/^node pi was removed; the session is gone/);
  expect(mdb.repos.runs.get(chat.id)).toMatchObject({ status: 'idle', node_id: null });
});

it('a master that starts ends the runs an earlier removal left without a node', async () => {
  mdb.repos.nodes.delete(node.id);
  expect(state()).toEqual({ run: 'running', task: 'in_progress' });
  const next = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  await next.ready();
  expect(state()).toEqual({ run: 'lost', task: 'ready' });
  await next.close();
});
