/**
 * A master that crashes while a pipeline's agent step waits for its run (VM-2440, SPEC §17.45.10): nobody watches that run
 * any more, so the next start stops it, as a timeout, a cancel or a shutdown would.
 */
import { randomBytes } from 'node:crypto';
import type { PipelineRun, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { PipelineService } from './service.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance | undefined;
let pipelineRun: PipelineRun;
let agentRun: Run;
let otherRun: Run;

const boot = async () => {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens: new TokenService({ repos: db.repos }),
    vault: new SecretVault({ repos: db.repos, key: randomBytes(32) }),
  });
  await app.ready();
};

/** What a crash leaves behind: pipeline run, step and job `running`, the step's agent run working on its node. */
function crash(stepOptions = '') {
  db = memoryDb();
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'ready', last_heartbeat_at: new Date().toISOString() } as never);
  const p = new PipelineService({ repos: db.repos }).create(
    {
      project: 'shop',
      yaml:
        'name: release-check\nsteps: [{name: check, target: {agent: {mode: test, instruction: Check the shop., ' +
        `token_cap: 100000}}${stepOptions}}]`,
    },
    { actor: 'owner', project: null, kind: 'owner' },
  );
  const job = db.repos.jobs.create({
    kind: 'pipeline_run',
    scope: 'project',
    project_id: shop.id,
    created_by: 'pipeline',
  } as never);
  db.sqlite.prepare("UPDATE jobs SET status = 'running', attempts = 1 WHERE id = ?").run(job.id);
  const run = db.repos.pipelineRuns.create({
    pipeline_id: p.id,
    pipeline_name: p.name,
    pipeline_version: p.version,
    project_id: shop.id,
    trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
    vars: {},
    status: 'running',
    created_by: 'owner',
    steps: [
      { name: 'check', phase: 'main', target: 'agent', status: 'running', attempts: 1, exit_code: null, outputs: {} },
    ],
  } as never);
  pipelineRun = db.repos.pipelineRuns.update(run.id, { job_id: job.id })!;
  const r = db.repos.runs.create({
    project_id: shop.id,
    mode: 'test',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    pipeline_step: {
      pipeline_run_id: run.id,
      pipeline: p.name,
      step: 'check',
      instruction: 'Check the shop.',
      inputs: {},
    },
  } as never);
  agentRun = db.repos.runs.update(r.id, { started_at: new Date().toISOString() } as never) as Run;
  const other = db.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    status: 'running',
    node_id: node.id,
  } as never);
  otherRun = db.repos.runs.update(other.id, { started_at: new Date().toISOString() } as never) as Run;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
});

const REASON = 'pipeline step check: interrupted by a master restart';

it('the run of the interrupted step is told to stop once its node is back; other runs go on', async () => {
  crash();
  await boot();
  expect(db.repos.pipelineRuns.get(pipelineRun.id)).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('interrupted by a master restart') as string,
  });
  expect(db.repos.runs.get(agentRun.id)).toMatchObject({
    reason: REASON,
    stamps: { stop_pending: { reason: REASON } },
  });
  expect(db.repos.runs.get(otherRun.id)?.stamps?.stop_pending).toBeUndefined();
});

it('also when the step resumes after the restart, so the resumed step has no run beside its own', async () => {
  crash(', resume_after_restart: true');
  await boot();
  const resumed = db.repos.events.list({ types: ['pipeline'], limit: 50 }).map((e) => e.type);
  expect(resumed).toContain('pipeline.resumed');
  expect(db.repos.runs.get(agentRun.id)?.stamps).toMatchObject({ stop_pending: { reason: REASON } });
});

it('a stop that was already on its way keeps its reason', async () => {
  crash();
  const pending = {
    reason: 'pipeline step check: shutdown',
    actor: 'pipeline',
    kill: false,
    at: new Date().toISOString(),
  };
  db.repos.runs.update(agentRun.id, { stamps: { stop_pending: pending } } as never);
  await boot();
  expect(db.repos.runs.get(agentRun.id)?.stamps?.stop_pending).toEqual(pending);
});
