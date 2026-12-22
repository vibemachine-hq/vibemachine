/**
 * VM-2222: a `pipeline_run` job cancelled on the Jobs page (`POST /jobs/:id/cancel`) while it waits for a slot leaves
 * its pipeline run `queued`: nothing ends the run until the pipeline's next dispatch, and with `concurrency: skip` a
 * start never dispatches, so every later trigger is recorded as skipped "run X is queued" until the master restarts.
 * Expected: the run ends `cancelled` with its job (executor.dispatch comment: "a queued run whose job ended without it
 * (cancelled through /jobs) would block the pipeline: end it"; SPEC §17.45.4 skip = "a trigger while one runs").
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import type { PipelineStepContext, PipelineTargetRunner } from '../../../../packages/master/src/pipelines/targets.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let dir: string;
const release: (() => void)[] = [];

/** A step that runs until the test releases it (or it is aborted). */
const held: PipelineTargetRunner = {
  run: (ctx: PipelineStepContext) =>
    new Promise((resolve) => {
      release.push(() => resolve({ exit_code: 0 }));
      ctx.signal.addEventListener('abort', () => resolve({ exit_code: 137 }), { once: true });
    }),
};

beforeEach(async () => {
  db = memoryDb();
  release.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'vibem-integ-jobs-'));
  const tokens = new TokenService({ repos: db.repos });
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    pipelineTargets: { node: held, http: held },
  });
  await app.ready();
});
afterEach(async () => {
  for (const r of release) r();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};
const add = async (name: string, rules = '', project: string | null = 'shop') => {
  const res = await call('POST', '/pipelines', owner, {
    ...(project ? { project } : {}),
    yaml: `
name: ${name}
${rules}
steps: [{name: a, target: {http: {url: "https://app.example.com/health"}}}]`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
};
const start = async (name: string) =>
  (await call('POST', `/pipelines/${name}/run?project=shop`, owner, {})).body as unknown as PipelineRun;
const status = (id: string) => db.repos.pipelineRuns.get(id)?.status;

describe('cancelling a pipeline_run job through /jobs', () => {
  it('ends the queued run, and a skip pipeline takes its next trigger', async () => {
    // Two other pipelines hold both slots (pipelines.max_parallel 2).
    await add('one');
    await add('two');
    await add('deploy', 'rules: {concurrency: skip}');
    const one = await start('one');
    const two = await start('two');
    await expect.poll(() => [status(one.id), status(two.id)]).toEqual(['running', 'running']);
    const queued = await start('deploy');
    expect(queued.status).toBe('queued');
    const job = db.repos.pipelineRuns.get(queued.id)!.job_id!;
    // The owner cancels the waiting job on the Jobs page.
    expect((await call('POST', `/jobs/${job}/cancel`, owner)).body.status).toBe('cancelled');
    for (const r of release.splice(0)) r();
    await expect.poll(() => [status(one.id), status(two.id)]).toEqual(['succeeded', 'succeeded']);
    // The next trigger of the pipeline: nothing runs any more, so it must start.
    const next = await start('deploy');
    expect({ cancelled: status(queued.id), next: next.status, error: next.error }).toEqual({
      cancelled: 'cancelled',
      next: 'queued',
      error: null,
    });
  });
});

describe('rights', () => {
  it("the global controller cannot cancel the owner's global pipeline run through its job", async () => {
    await add('release', '', null);
    const run = (await call('POST', '/pipelines/release/run', owner, {})).body as unknown as PipelineRun;
    await expect.poll(() => status(run.id)).toBe('running');
    // Refused on the pipeline route (VM-1800) …
    expect((await call('POST', `/pipeline-runs/${run.id}/cancel`, globalCtl)).status).toBe(403);
    // … and so it must be on the job of the same run.
    const res = await call('POST', `/jobs/${db.repos.pipelineRuns.get(run.id)!.job_id}/cancel`, globalCtl);
    await new Promise((r) => setTimeout(r, 50));
    expect({ status: res.status, run: status(run.id) }).toEqual({ status: 403, run: 'running' });
  });
});
