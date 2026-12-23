/**
 * VM-2222: a master that crashes (or is killed) while a pipeline's agent step waits for its run forgets that run: the
 * pipeline run ends as failed, or goes back to the queue at that step, but the agent run is never stopped. It goes on
 * without anybody watching its token cap, and a rerun or the resumed step starts a second one beside it.
 * Expected: the run of an interrupted agent step is stopped, as after a timeout, a cancel or a shutdown (SPEC
 * §17.45.10 "Timeout, cancel and shutdown stop the run"; the token cap is watched "during the run").
 */
import { randomBytes } from 'node:crypto';
import type { PipelineRun, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { PipelineService } from '../../../../packages/master/src/pipelines/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance | undefined;
let pipelineRun: PipelineRun;
let agentRun: Run;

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
beforeEach(() => {
  db = memoryDb();
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'ready', last_heartbeat_at: new Date().toISOString() } as never);
  const p = new PipelineService({ repos: db.repos }).create(
    {
      project: 'shop',
      yaml:
        'name: release-check\nsteps: [{name: check, target: {agent: {mode: test, instruction: Check the shop., ' +
        'token_cap: 100000}}}]',
    },
    { actor: 'owner', project: null, kind: 'owner' },
  );
  const job = db.repos.jobs.create({ kind: 'pipeline_run', scope: 'project', project_id: shop.id, created_by: 'pipeline' } as never);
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
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
});

it('after a crash the run of the interrupted agent step is stopped', async () => {
  await boot();
  for (let i = 0; i < 100 && db.repos.pipelineRuns.get(pipelineRun.id)?.status === 'running'; i++)
    await new Promise((r) => setTimeout(r, 20));
  // The pipeline side is over ...
  expect(db.repos.pipelineRuns.get(pipelineRun.id)).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('interrupted by a master restart') as string,
  });
  await new Promise((r) => setTimeout(r, 200));
  // ... so its agent run must have ended or be told to stop (a node that is not connected yet: a pending stop).
  const now = db.repos.runs.get(agentRun.id) as Run;
  const stopping = now.status !== 'running' || !!now.stamps?.stop_pending || !!now.stamps?.soft_stop;
  expect({ agent_run: now.status, stopping }).toMatchObject({ stopping: true });
});
