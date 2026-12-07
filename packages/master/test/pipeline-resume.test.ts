/**
 * Pipeline runs across a master restart (task VM-1025): a step marked `resume_after_restart` (a wait or a check that
 * is safe to repeat) puts its run back in the queue when a shutdown or a crash interrupts it, and the restarted master
 * continues there with the earlier steps' results and outputs; any other step still fails the run (never repeated
 * on its own). Steps run real `sh -c` processes through the fake target of test/pipeline-targets.ts.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { shellTarget } from './pipeline-targets.js';

let db: MasterDatabase;
let app: FastifyInstance | undefined;
let owner: string;
let dir: string;
let vault: SecretVault;
let tokens: TokenService;
/** Types of the events published so far. */
const events = () =>
  (
    db.sqlite.prepare("SELECT type FROM events WHERE type LIKE 'pipeline.%' ORDER BY seq").all() as { type: string }[]
  ).map((e) => e.type);

/** A master on the same database, as after a restart. */
async function boot(): Promise<FastifyInstance> {
  const a = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: { node: shellTarget(dir) },
  });
  await a.ready();
  return a;
}

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-resume-'));
  tokens = new TokenService({ repos: db.repos });
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  app = await boot();
});
afterEach(async () => {
  await app?.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const v = probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const run = (id: string) => db.repos.pipelineRuns.get(id)!;
const ended = (id: string) =>
  until(() => {
    const r = run(id);
    const job = r.job_id ? db.repos.jobs.get(r.job_id) : undefined;
    return ['succeeded', 'failed', 'cancelled'].includes(r.status) && job?.status !== 'running' ? r : undefined;
  }, `run ${id} to end`);
const lines = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8').trim() : '');

/** prep (once, an output) → wait (until the file `released` exists; resumable or not) → after. */
const yaml = (resumable: boolean) => `name: update
steps:
  - {name: prep, target: {node: {}}, run: 'echo prep >> prep.log; echo previous=img-1 >> "$VIBEM_OUTPUT"'}
  - name: wait
    target: {node: {}}
    run: 'echo "wait $VIBEM_STEP_PREP_PREVIOUS" >> wait.log; while [ ! -f released ]; do sleep 0.05; done'
    resume_after_restart: ${resumable}
  - {name: after, target: {node: {}}, run: 'echo after >> after.log'}
`;

async function startWaiting(resumable: boolean): Promise<PipelineRun> {
  const p = await call('POST', '/pipelines', { project: 'shop', yaml: yaml(resumable) });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const started = await call('POST', '/pipelines/update/run?project=shop', {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = (started.body as unknown as PipelineRun).id;
  await until(() => (lines('wait.log') ? true : undefined), 'the wait step to start');
  return run(id);
}

describe('pipeline runs across a master restart (VM-1025)', () => {
  it('a shutdown in a resumable step requeues the run; the restarted master continues there with the outputs', async () => {
    const r = await startWaiting(true);
    await app!.close(); // graceful shutdown (compose recreates the container)
    app = undefined;
    const queued = run(r.id);
    expect(queued.status).toBe('queued');
    expect(queued.steps.map((s) => [s.name, s.status])).toEqual([
      ['prep', 'succeeded'],
      ['wait', 'pending'],
      ['after', 'pending'],
    ]);
    expect(queued.steps[0]!.outputs).toEqual({ previous: 'img-1' });
    expect(events()).toContain('pipeline.resumed');
    expect(events()).not.toContain('pipeline.failed');

    writeFileSync(join(dir, 'released'), '');
    app = await boot();
    const done = await ended(r.id);
    expect(done.status, JSON.stringify(done)).toBe('succeeded');
    expect(lines('prep.log')).toBe('prep'); // never repeated
    expect(lines('wait.log').split('\n')).toEqual(['wait img-1', 'wait img-1']); // resumed with the output
    expect(lines('after.log')).toBe('after');
  });

  it('a crash (no shutdown) in a resumable step resumes it with a new job', async () => {
    const r = await startWaiting(true);
    await app!.close();
    app = undefined;
    // What a crash leaves behind: the run and its job still "running", the step still running.
    const q = run(r.id);
    const steps = q.steps.map((s) => (s.name === 'wait' ? { ...s, status: 'running' as const, attempts: 1 } : s));
    db.repos.pipelineRuns.update(r.id, { status: 'running', steps });
    db.sqlite.prepare("UPDATE jobs SET status = 'running', attempts = 1 WHERE id = ?").run(q.job_id);
    const oldJob = q.job_id;

    writeFileSync(join(dir, 'released'), '');
    app = await boot();
    const done = await ended(r.id);
    expect(done.status, JSON.stringify(done)).toBe('succeeded');
    expect(done.job_id).not.toBe(oldJob);
    expect(db.repos.jobs.get(oldJob!)?.status).toBe('failed');
    expect(lines('prep.log')).toBe('prep');
    expect(lines('after.log')).toBe('after');
  });

  it('a step without resume_after_restart still fails the run and is never repeated', async () => {
    const r = await startWaiting(false);
    await app!.close();
    app = undefined;
    expect(run(r.id)).toMatchObject({
      status: 'failed',
      error: 'interrupted by master shutdown: rerun it from the step',
    });
    writeFileSync(join(dir, 'released'), '');
    app = await boot();
    await new Promise((res) => setTimeout(res, 300));
    expect(run(r.id).status).toBe('failed');
    expect(lines('wait.log')).toBe('wait img-1');
    expect(lines('after.log')).toBe('');
  });
});
