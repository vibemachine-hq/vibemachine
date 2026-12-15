// VM-1993: pause after cycle (VM-945) ignores a work run kept on a usage limit (VM-1677, status idle): drainWaits
// (projects/pause-points.ts) counts idle runs only when taken over and never waits for a cycle task in progress, so
// the project pauses at once while the kept run still holds the cycle's task (and later resumes in the paused project).
// Expected: SPEC §6.2 "Pause after cycle": active runs keep their own tasks and finish, their work is merged and
// tested, then the point fires; SPEC §6.4 kept sessions: the run's "tasks stay with it".
import type { PausePoint, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { isLimitKept } from '../../../../packages/master/src/runs/limit-resume.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  project = (await call<Project>('POST', '/projects', { name: 'Drain', slug: 'drain' })).body;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

it('a dev run kept on a usage limit with its task in progress keeps the drain going', async () => {
  const a = (await call<Task>('POST', '/projects/drain/tasks', { title: 'A' })).body;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() });
  const token = tokens.create({ scope: `run:${run.id}` }).secret;
  expect((await call('POST', `/tasks/${a.key}/start`, {}, token)).status).toBe(200);
  // The run hits a usage limit after working a while: the node keeps its session, the master keeps it idle (VM-1677).
  mdb.repos.runs.update(run.id, {
    status: 'idle',
    session_ref: 'S1',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
  } as never);
  expect(isLimitKept(mdb.repos.runs.get(run.id)! as Run)).toBe(true);
  expect(mdb.repos.tasks.get(a.id)!.status).toBe('in_progress');

  const added = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  // The cycle's task is still in progress with the kept run: the project must drain, not pause at once.
  expect(added.body.fired_at, 'the pause point fired at once').toBeNull();
  expect(mdb.repos.projects.get(project.id)!.status).toBe('active');
  expect((added.body.waiting ?? []).join('\n')).toContain(run.id.slice(-6));
});
