// VM-2331 (found by bug hunt VM-2222): a run kept on a usage limit (VM-1677) resumed after the reset although its project
// was archived, done or deleted meanwhile (SPEC §4.1: "Archived/done projects start nothing"; the trash is "hidden,
// frozen, no runs") or its node was drained (SPEC §4.7: it "stays empty until uncordoned").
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

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let run: Run;
let clock: number;
let owner: string;
let resumed: string[];

beforeEach(async () => {
  // Only the interval timers are faked: the kept-session tick is a setInterval started on onReady.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  clock = Date.parse('2026-12-22T10:00:00.000Z');
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' } as never).secret;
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
    resume: (r: Run) => {
      resumed.push(r.id);
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  vi.spyOn((app as unknown as { nodes: { connected: (id: string) => boolean } }).nodes, 'connected').mockReturnValue(
    true,
  );
  await app.ready();
  // A dev run hit the account's 5-hour limit after some work; the node kept its session.
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  mdb.repos.accounts.update(account.id, {
    state: 'limited',
    limited_until: new Date(clock + 3 * HOUR).toISOString(),
  });
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Work' } as never);
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    task_ids: [task.id],
    account_id: account.id,
  } as never) as Run;
  mdb.repos.runs.update(created.id, { session_ref: 'S1' });
  const runs = (app as unknown as { runs: RunService }).runs;
  run = runs.idle(
    mdb.repos.runs.get(created.id) as Run,
    'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    `node:${node.id}`,
    { limitKept: true },
  );
  expect(run.status).toBe('idle');
  // The first start of the app loads its modules: over 10 s on a busy node.
}, 60_000);
afterEach(async () => {
  await app.close();
  mdb.close();
  vi.useRealTimers();
});

const api = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
/** The reset passes and the kept-session tick runs once. */
async function afterTheReset() {
  clock += 4 * HOUR;
  await tick();
}
async function tick() {
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

it('control: in an active project the kept run resumes after the reset', async () => {
  await afterTheReset();
  expect(resumed).toEqual([run.id]);
});

it.each(['archive', 'done'])(
  'after the owner set the project to %s its kept run does not start again',
  async (action) => {
    const res = await api('POST', `/projects/alpha/${action}`);
    expect(res.statusCode, res.body).toBe(200);
    await afterTheReset();
    expect(resumed).toEqual([]);
    // Opened again: the session is still there and goes on.
    expect((await api('POST', '/projects/alpha/resume')).statusCode).toBe(200);
    await tick();
    expect(resumed).toEqual([run.id]);
  },
);

it('a kept run counts as live for the delete: refused until it is stopped', async () => {
  const plan = await api('GET', '/projects/alpha/deletion-plan');
  expect(plan.json()).toMatchObject({ live_runs: 1 });
  const refused = await api('DELETE', '/projects/alpha', { confirm: 'alpha' });
  expect(refused.statusCode, refused.body).toBe(409);
  expect(mdb.repos.projects.get(project.id)?.status).toBe('active');
  const stopped = await api('POST', `/runs/${run.id}/stop`, {});
  expect(stopped.statusCode, stopped.body).toBeLessThan(300);
  const res = await api('DELETE', '/projects/alpha', { confirm: 'alpha' });
  expect(res.statusCode, res.body).toBe(200);
  await afterTheReset();
  expect(resumed).toEqual([]);
});

it('a kept run of a project already in the trash does not start again', async () => {
  mdb.repos.projects.update(project.id, { status: 'deleted' });
  await afterTheReset();
  expect(resumed).toEqual([]);
});

it('a kept run waits on a drained node and resumes after the uncordon', async () => {
  expect((await api('POST', `/nodes/${node.id}/drain`, {})).statusCode).toBe(200);
  // The drain is complete: nothing active is left on the node.
  expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
  await afterTheReset();
  expect(resumed).toEqual([]);
  const runs = (app as unknown as { runs: RunService }).runs;
  await expect(runs.resumeLimited(run, 'go on', 'system')).rejects.toMatchObject({
    statusCode: 409,
    details: { reason: 'resume_blocked' },
  });
  expect((await api('POST', `/nodes/${node.id}/uncordon`, {})).statusCode).toBe(200);
  await tick();
  expect(resumed).toEqual([run.id]);
});

it.each([
  ['draining', null, false],
  ['cordoned', 'auto_update', false],
  ['cordoned', 'update_plan', false],
  ['cordoned', 'image_update', false],
  ['cordoned', 'protocol_mismatch', false],
  // The owner's plain cordon: the node goes on with its own sessions (VM-959).
  ['cordoned', 'owner', true],
] as const)('node %s (%s): the kept run resumes = %s', (status, cordon_reason, resumes) => {
  mdb.repos.nodes.update(node.id, { status, cordon_reason });
  const hold = (app as unknown as { runs: RunService }).runs.resumeHold(run);
  if (resumes) expect(hold).toBeNull();
  else expect(hold).toMatch(/^node pi is /);
});
