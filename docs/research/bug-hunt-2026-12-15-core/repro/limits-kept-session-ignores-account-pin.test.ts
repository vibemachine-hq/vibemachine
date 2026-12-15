// VM-1993: a dev run whose task's run profile pins account claude-b (allow_fallback false) is kept idle on claude-b's
// usage limit (VM-1677); the master's LimitedSessions tick (app.ts wiring: `another` = accounts.select without the
// run's pin) moves the session to claude-a and resumes it there.
// Expected (SPEC "How a run profile decides a dev run", VM-1911): when the pinned account cannot take the run
// (limited, …) the run does not fall back; "Only with `allow_fallback` does it fall back". The kept session must wait.
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { RunDispatcher, RunService } from '../../../../packages/master/src/runs/index.js';
import { LIMIT_RESUME_TICK_MS } from '../../../../packages/master/src/runs/limit-resume.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let clock: number;
let resumed: { id: string; account_id: string | null; from: string | undefined }[];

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
    resume: (run: Run, _text: string, _att: unknown, from?: { id: string; name: string }) => {
      resumed.push({ id: run.id, account_id: run.account_id, from: from?.name });
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  // The run's node is connected (its kept worktree lives there).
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

it('a kept session of a run pinned to claude-b (no fallback) waits for claude-b instead of moving to claude-a', async () => {
  const a = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
    priority: 0,
  });
  const b = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-b',
    kind: 'subscription',
    nodes: [node.id],
    priority: 1,
  });
  // claude-b hit its 5-hour limit; it resets in 3 hours.
  mdb.repos.accounts.update(b.id, { state: 'limited', limited_until: new Date(clock + 3 * 3600_000).toISOString() });
  const task = mdb.repos.tasks.create({
    project_id: project.id,
    title: 'Pinned work',
    run_profile: { account: 'claude-b', allow_fallback: false },
  } as never);
  // The dev run worked on claude-b (the pin) for > 5 min, hit the limit and the node kept its session.
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [task.id],
    account_id: b.id,
    stamps: { account_pin: 'claude-b', run_profile: 'account=claude-b' },
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' }); // the provider session the node kept

  // One LimitedSessions tick (every minute).
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

  // claude-a must not take the pinned run: no resume while claude-b is limited, the run stays on claude-b.
  expect(resumed, `resumed on ${resumed.map((r) => r.account_id).join(',')} (claude-a = ${a.id})`).toEqual([]);
  expect((mdb.repos.runs.get(run.id) as Run).account_id).toBe(b.id);
});

it('control: an unpinned kept session moves to claude-a while claude-b is limited (the harness drives the tick)', async () => {
  const a = mdb.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', nodes: [node.id] });
  const b = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-b',
    kind: 'subscription',
    nodes: [node.id],
    priority: 1,
  });
  mdb.repos.accounts.update(b.id, { state: 'limited', limited_until: new Date(clock + 3 * 3600_000).toISOString() });
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Plain work' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [task.id],
    account_id: b.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' });
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(resumed).toEqual([{ id: run.id, account_id: a.id, from: 'claude-b' }]);
});
