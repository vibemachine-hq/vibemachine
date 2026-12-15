// VM-1993 (race-): a test run's `verify` checks only the as-of-start half of what `tasks/next` filters (VM-1962), not
// the merge half (VM-529/VM-923): a review task whose work is not on merge_to yet — its dev run is still active and
// did not merge it on review (`vibem task review --no-merge`, a held or failed per-task merge) — is not offered by
// `vibem next`, yet a direct verify of it answers 200 and marks it done, although no checkout has that work.
// Expected (SPEC §4 next-task selection and VM-529: "Review tasks whose work is not on the merge branch yet are no test
// run's"; VM-1962: verify refuses what `next` would not offer because the session's checkout lacks it).
import type { Project, Run, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  // The repository clock near the real one: `unmergedReview` looks two days back from Date.now().
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(async () => {
  n += 1;
  const made = (await call<Project>('POST', '/projects', { name: `Race U ${n}`, slug: `race-u-${n}` })).body;
  project = mdb.repos.projects.update(made.id, {
    config_overrides: { workflow: { mode: 'parallel' }, cycle: { max_hours: 10_000 } },
  } as never)!;
});

type Err = { error: { code: string; message: string; details?: { reason?: string } } };

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

function startRun(mode: Run['mode']): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

it('a test run cannot verify a review task whose work is not merged yet (its dev run is still active)', async () => {
  const t = (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title: 'Unmerged work', acceptance: ['x'] }))
    .body;
  const d = startRun('dev');
  expect((await call('POST', `/tasks/${t.key}/start`, {}, d.token)).status).toBe(200);
  // Reviewed without a per-task merge: the work merges when D ends (D goes on with other tasks).
  expect((await call('POST', `/tasks/${t.key}/review`, {}, d.token)).status).toBe(200);
  const x = startRun('test');
  const offered = await call<TaskNext>('GET', `/projects/${project.slug}/tasks/next`, undefined, x.token);
  // Not offered: its run had not ended when the session started (testRunScope) and its work is not merged (VM-529).
  expect(offered.body.task).toBeNull();
  const verify = await call<Task & Err>('POST', `/tasks/${t.key}/verify`, { note: 'all criteria pass' }, x.token);
  expect({ status: verify.status, task: mdb.repos.tasks.get(t.id)!.status }).toEqual({ status: 409, task: 'review' });
});
