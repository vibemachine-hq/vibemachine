// VM-2222: a design variant's run kept on a usage limit (VM-1677) moves to any other account of the provider, also to one
// the variant does not name: nothing on the run says that it draws a variant (app.ts `another` asks only for the run
// profiles of its tasks). Third automatic path beside the two in plc-variant-retry-loses-profile.test.ts.
// Expected: SPEC §6.2.1 (VM-504): "when its `accounts` name accounts of the provider, only those"; SPEC (VM-1728): "a
// design variant's accounts are a pin (their order)"; a strict pin keeps the session waiting (VM-2029).
import type { Node, Run, Task } from '@vibem/shared';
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
import { TaskService } from '../../../../packages/master/src/tasks/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let node: Node;
let clock: number;
let resumed: (string | null)[];

beforeEach(async () => {
  // Only the interval timers are faked: the kept-session tick is a setInterval started on onReady.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  clock = Date.parse('2026-12-22T10:00:00.000Z');
  mdb = memoryDb();
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
    now: () => clock,
  });
  resumed = [];
  (app as unknown as { runs: RunService }).runs.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: () => Promise.resolve(),
    resume: (run: Run) => {
      resumed.push(mdb.repos.accounts.get(run.account_id!)!.name);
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

/** The first variant's run, kept on `claude-design` (limited for three hours); `accounts` = what the variant names. */
async function kept(accounts: string[]) {
  mdb.repos.accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', nodes: [node.id], priority: 0 });
  const own = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-design',
    kind: 'subscription',
    nodes: [node.id],
    priority: 1,
  });
  mdb.repos.accounts.update(own.id, { state: 'limited', limited_until: new Date(clock + 3 * 3600_000).toISOString() });
  const project = mdb.repos.projects.create({
    slug: 'alpha',
    name: 'Alpha',
    config_overrides: {
      task_types: {
        design: { variants: [{ name: 'calm', provider: 'claude', accounts }, { name: 'bold', provider: 'claude' }] },
      },
    },
  } as never);
  mdb.repos.tasks.create({ project_id: project.id, title: 'Draw the page', type: 'design' } as never);
  // The scheduler's own split of the design into its variants.
  const [first] = new TaskService({ db: mdb }).variantWork(project.id);
  expect(first).toMatchObject({ variant: { name: 'calm', accounts } });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [(first!.task as Task).id],
    account_id: own.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' });
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

it('a kept session of a variant that names its account waits for it instead of moving to another account', async () => {
  await kept(['claude-design']);
  expect(resumed, 'accounts the session was resumed on').toEqual([]);
});

it('control: a variant without accounts of its own moves to the usable account', async () => {
  await kept([]);
  expect(resumed).toEqual(['claude-main']);
});
