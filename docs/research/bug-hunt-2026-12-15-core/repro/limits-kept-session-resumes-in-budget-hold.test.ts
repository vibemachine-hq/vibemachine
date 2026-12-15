// VM-1993: a work run kept idle on a usage limit (VM-1677) is resumed by the master's LimitedSessions tick while its
// project is held for the daily budget: resumeLimited checks no budget hold (RunService.start does, 409), and the
// budget's check() only stops queued/starting/running runs, so the kept session wakes up and spends during the hold.
// Expected (SPEC §6.4 / usage/budget.ts header, task 55): when daily_usd is reached the project is held — "the
// scheduler starts nothing for it until the rolling 24 h spend falls below the budget"; a soft-stop-like hold must not
// be defeated by a resume (same class as VM-1803).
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
import { BudgetMonitor } from '../../../../packages/master/src/usage/budget.js';
import { UsageService } from '../../../../packages/master/src/usage/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

it('a kept session is not resumed while its project is held for the daily budget', async () => {
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  // budget.daily_usd 10 (global layer = the cluster cap) and $12 spent in the last 24 h by another run.
  mdb.repos.config.put({ budget: { daily_usd: 10 } } as never);
  const spender = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    account_id: account.id,
  } as never) as Run;
  new UsageService({ repos: mdb.repos, now: () => clock }).record(
    spender,
    new Date(clock - 3600_000).toISOString(),
    { usage: { input: 10, output: 10, cache_read: 0, cache_write: 0, cost_usd: 12 } as never },
  );
  mdb.repos.runs.update(spender.id, { status: 'succeeded', ended_at: new Date(clock - 3000_000).toISOString() });
  // The hold is in force: a start would be refused (same data, the product's BudgetMonitor).
  const hold = new BudgetMonitor({ repos: mdb.repos, now: () => clock }).holdMessage(project);
  expect(hold).toMatch(/daily budget reached/);

  // A dev run kept idle on the account's limit; the limit has reset since, the account is usable again.
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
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
    account_id: account.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' });

  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

  // The held project must not spend: the kept session waits (or ends) instead of resuming during the hold.
  expect(resumed, 'the kept session was resumed during the daily budget hold').toEqual([]);
  expect((mdb.repos.runs.get(run.id) as Run).status).not.toBe('starting');
});
