// VM-2222: removing a node (DELETE /nodes/:id, VM-274) sets `node_id` of its runs to null and looks after none of them.
// Every pass that would end them goes by the node (`onNodeUnreachable`, `onNodeSessions`, both `list({ node_id })`), so:
// - an offline node is removed although runs are live on it (only a connected one refuses): they stay `running` for
//   good, hold their tasks and the project's only stream;
// - a run kept on a usage limit is no reason to refuse even on a connected node: it can never resume, but counts as the
//   project's active run until its 36 h are over.
// Expected (SPEC §3.3, dispatch.ts onNodeUnreachable): runs of a node that is gone are `lost`, "their tasks go back to
// the queue now".
import { createRequire } from 'node:module';
import type { Node, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { RunService } from '../../../../packages/master/src/runs/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

// pino is a dependency of the master package, not of the repo root.
const { pino } = createRequire(new URL('../../../../packages/master/package.json', import.meta.url))('pino');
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
