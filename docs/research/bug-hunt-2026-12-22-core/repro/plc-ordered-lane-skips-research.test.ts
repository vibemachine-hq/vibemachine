// VM-2222: an ordered lane with the policy `stop` hands out its tasks out of order when kinds of work mix: once a dev
// run of the lane worked on a dev task, the order walk (tasks/service.ts, `if (... || !routed(t)) continue`) passes over
// a ready research or design task as if it were finished and gives the run the task after it. VM-1839 made dev runs keep
// one kind of work; the ordered walk was not told.
// Expected: SPEC §17.35 (VM-863): `tasks/next` for the lane "returns the first task that is not done, cancelled, verified
// or in review"; when it cannot be taken "`stop` (default) — the lane waits and its `idle_reason` names the task".
import type { Project, Task } from '@vibem/shared';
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
let tokens: TokenService;
let owner: string;
let controller: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({
    slug: 'demo',
    name: 'Demo',
    config_overrides: { workflow: { max_dev_runs: 2 } },
  } as never) as Project;
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const task = async (body: object) => (await call<Task>('POST', '/projects/demo/tasks', body)).body;

/** Opens the ordered lane [schema (dev), `second`, importer (dev)] and a dev run of it that finished the first task. */
async function laneRun(second: object) {
  const schema = await task({ title: 'Add the import schema' });
  const mid = await task(second);
  const importer = await task({ title: 'Build the importer on the chosen format' });
  const lane = await call<{ id: string; key: string }>('POST', '/projects/demo/lanes', {
    name: 'Import',
    tasks: [schema.key, mid.key, importer.key],
    ordered: true,
    owned_paths: ['packages/import/**'],
    justification: 'the import package shares no files with the rest',
  });
  expect(lane.status, JSON.stringify(lane.body)).toBe(201);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    lane_id: lane.body.id,
    started_at: new Date().toISOString(),
  } as never);
  const token = tokens.create({ scope: `run:${run.id}` }).secret;
  const next = () => call<{ task: Task | null; reason?: string }>('GET', '/projects/demo/tasks/next?mode=dev', undefined, token);
  // The run works on the first task of the lane and hands it in.
  expect((await next()).body.task?.key).toBe(schema.key);
  expect((await call('POST', `/tasks/${schema.key}/start`, {}, token)).status).toBe(200);
  mdb.repos.tasks.update(schema.id, { status: 'review' });
  return { schema, mid, importer, next };
}

it.each(['research', 'design'] as const)(
  'policy stop: a dev run does not skip the ready %s task that is next in the order',
  async (type) => {
    const { mid, importer, next } = await laneRun({ title: 'Choose the import format', type });
    // Who asks for the lane without a run (the scheduler, the lane view) is told the right task.
    const lane = await call<{ task: Task | null }>(
      'GET',
      '/projects/demo/tasks/next?mode=dev&lane=A',
      undefined,
      controller,
    );
    expect(lane.body.task?.key, JSON.stringify(lane.body)).toBe(mid.key);
    const got = await next();
    expect(got.body.task?.key ?? null, `the run got ${importer.key}, which comes after ${mid.key}`).toBeNull();
  },
);

it('control: a blocked dev task in the same place holds the lane', async () => {
  const { mid, next } = await laneRun({ title: 'Choose the import format' });
  mdb.repos.tasks.update(mid.id, { status: 'blocked' });
  const got = await next();
  expect(got.body.task).toBeNull();
  expect(got.body.reason).toContain(`${mid.key} is blocked`);
});
