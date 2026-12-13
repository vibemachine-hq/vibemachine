// VM-1721 bug hunt, wave 2 (runs2): a soft-stopped run (budget / guard / controller stop, VM-1656) that hits a usage
// limit inside its 2-minute window is kept idle on the limit (VM-1677) instead of being stopped: finishSoftStops only
// looks at `running` runs, so the stop never happens; LimitedSessions resumes the session after the reset (spending
// the provider usage a budget stop was meant to stop) and holds its tasks up to 36 h meanwhile.
// Expected (SPEC §17.19): "2 minutes later the master stops it through its node like any stop"; §VM-1677: "Stopping it
// ends it like any idle run". The node-side exit path is simulated with RunService.idle(), exactly what
// NodeRunDispatcher.onExit does for `run.exit {outcome: limited, session_kept: true}` (dispatch.ts onExit).
import { SOFT_STOP_MS, type Account, type Node, type Project, type Run } from '../../../../packages/shared/src/index.js';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { RunDispatcher, RunService } from '../../../../packages/master/src/runs/index.js';
import { LimitedSessions, isLimitKept } from '../../../../packages/master/src/runs/limit-resume.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let clock: number;
let stopped: string[];

beforeEach(async () => {
  clock = Date.parse('2026-12-12T10:00:00.000Z');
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
  stopped = [];
  runs().setDispatcher({
    start: () => Promise.resolve(),
    stop: (run) => {
      stopped.push(run.id);
      return Promise.resolve(true);
    },
    steer: () => Promise.resolve(),
  } as RunDispatcher);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const runs = () => (app as unknown as { runs: RunService }).runs;
const get = (id: string) => mdb.repos.runs.get(id) as Run;

it('a soft-stopped run kept idle on a usage limit is stopped when its window is over, never resumed', async () => {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    task_ids: [task.id],
    session_ref: 'S1',
  } as never) as Run;
  await runs().softStop(run, 'budget', 'system', 'daily budget reached');
  expect(get(run.id).stamps.soft_stop?.kind).toBe('budget');

  // Within the window the session hits a usage limit after working > 5 min: the node keeps it (session_kept).
  clock += 30_000;
  runs().idle(get(run.id), 'usage limit (five_hour) — the session is kept and resumes after the reset', 'node:pi');
  expect(isLimitKept(get(run.id))).toBe(true);

  clock += SOFT_STOP_MS;
  await runs().finishSoftStops();
  // BUG: still idle, the budget stop never happens.
  expect(get(run.id).status).toBe('stopped');

  // And the limit resumer must not wake it up again.
  const resumed: string[] = [];
  const limited = new LimitedSessions({
    idle: () => mdb.repos.runs.list({ status: 'idle' }) as Run[],
    account: () => ({ id: 'a', name: 'claude-a' }) as Account,
    usable: () => true,
    another: () => null,
    connected: () => true,
    resume: (r) => {
      resumed.push(r.id);
      return Promise.resolve();
    },
    expire: () => undefined,
    now: () => clock,
  });
  await limited.tick();
  expect(resumed).toEqual([]);
});
