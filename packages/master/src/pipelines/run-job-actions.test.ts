/**
 * VM-2240: the job of a pipeline run on the Jobs page and on a chat's progress card. Cancel follows the rules and has
 * the effects of the pipeline's own cancel; Retry is refused with a pointer to Rerun.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import type { PipelineStepContext, PipelineTargetRunner } from './targets.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let shopCtl: string;
let shopId: string;
let tokens: TokenService;
let dir: string;
const release: ((exitCode?: number) => void)[] = [];

let attempts = 0;
/** A step that runs until the test releases it (or it is aborted). */
const held: PipelineTargetRunner = {
  run: (ctx: PipelineStepContext) =>
    new Promise((resolve) => {
      attempts++;
      release.push((exit_code = 0) => resolve({ exit_code }));
      ctx.signal.addEventListener('abort', () => resolve({ exit_code: 137 }), { once: true });
    }),
};

beforeEach(async () => {
  db = memoryDb();
  release.length = 0;
  attempts = 0;
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-job-'));
  tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  shopId = shop.id;
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  shopCtl = tokens.create({ scope: `controller:${shop.id}` }).secret;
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
const jobOf = (id: string) => db.repos.jobs.get(db.repos.pipelineRuns.get(id)!.job_id!)!;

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
    expect({ status: res.status, run: status(run.id) }).toEqual({ status: 403, run: 'running' });
  });

  it('a project controller without pipelines.run cannot cancel a run of its project through its job', async () => {
    await call('PATCH', '/projects/shop/config', owner, {
      permissions: { project_controller: { pipelines: { run: 'deny' } } },
    });
    await add('deploy');
    const run = await start('deploy');
    await expect.poll(() => status(run.id)).toBe('running');
    expect((await call('POST', `/pipeline-runs/${run.id}/cancel`, shopCtl)).status).toBe(403);
    const res = await call('POST', `/jobs/${jobOf(run.id).id}/cancel`, shopCtl);
    expect({ status: res.status, run: status(run.id) }).toEqual({ status: 403, run: 'running' });
  });
});

describe('cancelling as the owner', () => {
  it('stops a running run through its job', async () => {
    await add('deploy');
    const run = await start('deploy');
    await expect.poll(() => status(run.id)).toBe('running');
    expect((await call('POST', `/jobs/${jobOf(run.id).id}/cancel`, owner)).status).toBe(200);
    await expect.poll(() => [status(run.id), jobOf(run.id).status]).toEqual(['cancelled', 'cancelled']);
    expect(db.repos.pipelineRuns.get(run.id)?.error).toMatch(/^cancelled by /);
  });
});

describe('retrying a pipeline_run job through /jobs', () => {
  it('does not call a failed deploy succeeded without running it', async () => {
    await add('deploy');
    const run = await start('deploy');
    await expect.poll(() => status(run.id)).toBe('running');
    for (const r of release.splice(0)) r(1);
    await expect.poll(() => jobOf(run.id).status).toBe('failed');
    expect({ run: status(run.id), attempts }).toEqual({ run: 'failed', attempts: 1 });
    // Jobs page: Retry on the failed job.
    const res = await call('POST', `/jobs/${jobOf(run.id).id}/retry`, owner);
    expect(res).toMatchObject({
      status: 409,
      body: { error: { details: { reason: 'pipeline_run', run_id: run.id } } },
    });
    const after = { job: jobOf(run.id).status, run: status(run.id), attempts };
    expect(after).toEqual({ job: 'failed', run: 'failed', attempts: 1 });
  });

  it('does not tell the chat session that follows the deploy that it succeeded', async () => {
    await add('deploy');
    const run = await start('deploy');
    await expect.poll(() => status(run.id)).toBe('running');
    // A controller session follows the deploy with a progress card (`vibem chat progress job <id>`).
    const chat = db.repos.runs.create({
      project_id: shopId,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const card = await call('POST', `/runs/${chat.id}/chat-requests`, token, {
      kind: 'progress',
      spec: { ref: { type: 'job', id: jobOf(run.id).id } },
    });
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    const answer = async () =>
      (await call('GET', `/chat-requests/${String(card.body.id)}`, owner)).body.answer as Record<
        string,
        unknown
      > | null;
    for (const r of release.splice(0)) r(1);
    await expect.poll(async () => (await answer())?.status).toBe('failed');
    // The owner presses Retry on the card.
    const res = await call('POST', `/chat-requests/${String(card.body.id)}/retry`, owner);
    expect(res.status).toBe(409);
    const told = await answer();
    expect({ told: told?.status, ok: told?.ok, run: status(run.id), attempts }).toEqual({
      told: 'failed',
      ok: false,
      run: 'failed',
      attempts: 1,
    });
  });
});
