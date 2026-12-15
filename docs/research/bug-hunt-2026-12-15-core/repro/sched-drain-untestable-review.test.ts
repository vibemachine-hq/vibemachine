// VM-1993: pause after cycle (VM-945) waits for every review task of the cycle to be tested, also one no test run can
// take (VM-1540: it waits for a dependency that is still ready). The drain gives dev runs nothing new, so that
// dependency never starts: no run can ever start, the drain never ends and the project never pauses or asks.
// Expected: SPEC §6.2 "Pause after cycle" fires with the cycle's tasks "done, merged, tested and left over"; SPEC §6.2
// VM-1540: a review task no test run can take makes no test due — it is left over, not a test the drain waits for.
import type { NextModeView, PausePoint, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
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

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

it('a drain whose only review task no test run can take still ends', async () => {
  const y = (await call<Task>('POST', '/projects/drain/tasks', { title: 'prerequisite Y' })).body;
  const x = mdb.repos.tasks.create({
    project_id: project.id,
    title: 'feature X',
    status: 'review',
    depends_on: [y.id],
  } as never);
  const added = await call<PausePoint>('POST', '/projects/drain/pause-points', { after_cycle: true });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  // Nothing can run: dev runs get no new task while draining, and no test run can take X (it waits for Y).
  const mode = (await call<NextModeView>('GET', '/projects/drain/next-mode')).body;
  expect(mode.mode).toBeNull();
  expect(mode.inputs?.test_held).toMatch(/no task in review can be verified now/);
  // …so the drain must not wait for X's test for ever.
  expect(added.body.waiting ?? [], 'the drain waits for a test that can never start').not.toContain(
    `${x.key} in review, waits for a test run`,
  );
});
