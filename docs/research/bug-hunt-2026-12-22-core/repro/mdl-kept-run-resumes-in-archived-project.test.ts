// VM-2222: a run kept on a usage limit (VM-1677) is resumed after the reset whatever became of its project meanwhile.
// RunService.start refuses archived, done and deleted projects, resumeLimited checks only the budget and the room, and
// archiving or deleting neither stops nor counts an `idle` run. So a project the owner put away hours ago starts to
// work again by itself: usage, commits, a merge at the end. Expected (SPEC §4.1): "Archived/done projects start
// nothing"; the trash is "hidden, frozen, no runs".
import { createRequire } from 'node:module';
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { RunDispatcher, RunService } from '../../../../packages/master/src/runs/index.js';
import { LIMIT_RESUME_TICK_MS } from '../../../../packages/master/src/runs/limit-resume.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

// pino is a dependency of the master package, not of the repo root.
const { pino } = createRequire(new URL('../../../../packages/master/package.json', import.meta.url))('pino');
const HOUR = 3_600_000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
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
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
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
});
afterEach(async () => {
  await app.close();
  mdb.close();
  vi.useRealTimers();
});

const api = (method: 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
/** The reset passes and the kept-session tick runs once. */
async function afterTheReset() {
  clock += 4 * HOUR;
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

it('control: in an active project the kept run resumes after the reset', async () => {
  await afterTheReset();
  expect(resumed).toEqual([run.id]);
});

it.each(['archive', 'done'])('after the owner set the project to %s its kept run does not start again', async (action) => {
  const res = await api('POST', `/projects/alpha/${action}`);
  expect(res.statusCode, res.body).toBe(200);
  await afterTheReset();
  expect(resumed).toEqual([]);
});

it('after the owner deleted the project (trash) its kept run does not start again', async () => {
  const res = await api('DELETE', '/projects/alpha', { confirm: 'alpha' });
  // A refusal because of the kept run ("stop them first") would be fine too: then nothing was deleted.
  if (res.statusCode === 409) return;
  expect(res.statusCode, res.body).toBe(200);
  expect(mdb.repos.projects.get(project.id)?.status).toBe('deleted');
  await afterTheReset();
  expect(resumed).toEqual([]);
});
