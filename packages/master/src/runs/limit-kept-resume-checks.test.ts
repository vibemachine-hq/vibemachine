// A run kept on a usage limit (VM-1677) resumes only where a start could run it (VM-2029, found by bug hunt VM-1993):
// a strict run-profile pin (no allow_fallback) keeps it waiting for the pinned account instead of moving it to
// another one (VM-1911), and a project held for its daily budget (task 55) does not resume it while the hold lasts.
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
import { keptMoveAllowed, LIMIT_RESUME_TICK_MS } from './limit-resume.js';
import { BudgetMonitor } from '../usage/budget.js';
import { UsageService } from '../usage/service.js';
import { memoryDb } from '../../test/db.js';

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

it('an unpinned kept session moves to claude-a while claude-b is limited', async () => {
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
  new UsageService({ repos: mdb.repos, now: () => clock }).record(spender, new Date(clock - 3600_000).toISOString(), {
    usage: { input: 10, output: 10, cache_read: 0, cache_write: 0, cost_usd: 12 } as never,
  });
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
  expect((mdb.repos.runs.get(run.id) as Run).status).toBe('idle');
  // A direct resume is refused like a start (409) and leaves the session kept.
  const runs = (app as unknown as { runs: RunService }).runs;
  await expect(runs.resumeLimited(mdb.repos.runs.get(run.id) as Run, 'continue', 'owner')).rejects.toMatchObject({
    statusCode: 409,
  });
  expect((mdb.repos.runs.get(run.id) as Run).status).toBe('idle');
});

it('keptMoveAllowed: a named strict pin only its account, a provider pin any of it, allow_fallback anything', () => {
  const accounts = { getByName: (n: string) => (n === 'claude-b' ? { id: 'B' } : undefined) };
  const run = { provider: 'claude', model: 'm' } as const;
  const named = { account: 'claude-b', allow_fallback: false };
  expect(keptMoveAllowed(run, { id: 'A' }, [named], accounts)).toBe(false);
  expect(keptMoveAllowed(run, { id: 'B' }, [named], accounts)).toBe(true);
  expect(keptMoveAllowed(run, { id: 'A' }, [{ account: 'provider:claude', allow_fallback: false }], accounts)).toBe(
    true,
  );
  expect(keptMoveAllowed(run, { id: 'A' }, [{ ...named, allow_fallback: true }], accounts)).toBe(true);
  expect(keptMoveAllowed(run, { id: 'A' }, [null], accounts)).toBe(true);
  expect(keptMoveAllowed(run, { id: 'A' }, [null, named], accounts)).toBe(false);
});
