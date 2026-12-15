// VM-2035 (found by bug hunt VM-1993): a work run kept idle on a usage limit (VM-1677) frees its slot (the scheduler counts only
// queued/starting/running work runs), so the scheduler fills the slot meanwhile; after the reset the master's
// LimitedSessions tick resumes the kept session without any slot check, and the cluster runs more work runs than
// cluster.max_parallel_runs (and the node more than its max_runs), all on the account whose window just reset.
// Expected (SPEC §7 Scheduler): "Global cap cluster.max_parallel_runs + per-node capacity.max_runs"; work runs count
// toward run caps (only controllers and chats do not). A kept session resumes when a slot is free.
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { RunDispatcher, RunService } from './index.js';
import { LIMIT_RESUME_TICK_MS } from './limit-resume.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let clock: number;
let resumed: string[];

beforeEach(async () => {
  // Only the interval timers are faked: the kept-session tick is a setInterval started on onReady.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  clock = Date.parse('2026-12-15T10:00:00.000Z');
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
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
  resumed = [];
  (app as unknown as { runs: RunService }).runs.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: () => Promise.resolve(),
    resume: (run: Run) => {
      resumed.push(run.id);
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  vi.spyOn((app as unknown as { nodes: { connected: (id: string) => boolean } }).nodes, 'connected').mockReturnValue(
    true,
  );
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
  vi.useRealTimers();
});

const ACTIVE = new Set(['queued', 'starting', 'running']);
const activeWorkRuns = () =>
  mdb.repos.runs.list({}).filter((r) => ACTIVE.has(r.status) && ['dev', 'test', 'merge'].includes(r.mode));

it('a kept session does not resume past cluster.max_parallel_runs while its slot was taken meanwhile', async () => {
  mdb.repos.config.put({ cluster: { max_parallel_runs: 1 } } as never);
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  // While the kept run waited, the scheduler used the free slot: one dev run is running (the cap is 1).
  const t1 = mdb.repos.tasks.create({ project_id: project.id, title: 'Other work' } as never);
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    task_ids: [t1.id],
    account_id: account.id,
  } as never);
  // The kept dev run: its account's limit reset, the account is usable.
  const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Kept work' } as never);
  const kept = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [t2.id],
    account_id: account.id,
  } as never) as Run;
  mdb.repos.runs.update(kept.id, { session_ref: 'S1' });
  expect(activeWorkRuns()).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

  // At most max_parallel_runs (1) active work runs: the kept session waits for the slot.
  expect(resumed, 'the kept session resumed beside the running run (cap 1)').toEqual([]);
  expect(activeWorkRuns().length).toBeLessThanOrEqual(1);
});

it('a kept session does not resume past its node capacity.max_runs; it resumes once a slot is free', async () => {
  mdb.repos.nodes.update(node.id, { capacity: { ...node.capacity, max_runs: 1 } } as never);
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  const t1 = mdb.repos.tasks.create({ project_id: project.id, title: 'Other work' } as never);
  const other = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    task_ids: [t1.id],
    account_id: account.id,
  } as never);
  const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Kept work' } as never);
  const kept = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [t2.id],
    account_id: account.id,
  } as never) as Run;
  mdb.repos.runs.update(kept.id, { session_ref: 'S1' });
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(resumed).toEqual([]);
  // The other run ends: the slot is free and the next tick resumes the kept session.
  mdb.repos.runs.update(other.id, { status: 'succeeded', ended_at: new Date(clock).toISOString() });
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(resumed).toEqual([kept.id]);
});
