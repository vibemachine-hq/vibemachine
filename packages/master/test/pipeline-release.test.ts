/**
 * The release pipeline (task VM-1361, docs/pipelines/release.yaml) through the app on the fake git provider: the
 * definition as shipped saves and its dry-run passes; a run waits for the owner's card, reads package.json's version
 * on develop, merges develop into main with a merge commit and tags that commit; a second run with the same version
 * is refused before it merges; a red CI of develop stops before the merge.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MergeBranchInput, PipelineRun, PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { GitTarget } from '../src/pipelines/targets/git.js';
import { memoryDb } from './db.js';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const RELEASE_YAML = readFileSync(join(REPO, 'docs/pipelines/release.yaml'), 'utf8');
const DEV = 'd'.repeat(40);
const MAIN = 'a'.repeat(40);
const MERGE = 'e'.repeat(40);
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'skipped', 'rejected'];

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let git: FakeGitProvider;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  git = new FakeGitProvider('acme');
  git.repos.set('vibemachine', { name: 'vibemachine' } as never);
  git.heads.set('vibemachine:develop', DEV);
  git.heads.set('vibemachine:main', MAIN);
  git.files.set('vibemachine', new Map([['package.json', '{\n  "name": "vibemachine",\n  "version": "0.5.1"\n}\n']]));
  git.checks.set(`vibemachine:${DEV}`, [{ name: 'gate', state: 'success', url: null, description: '' }]);
  // A merge moves main to the merge commit (the fake keeps no history of its own).
  const merge = git.mergeBranch.bind(git);
  git.mergeBranch = async (input: MergeBranchInput) => {
    const r = await merge(input);
    if (r.status !== 'merged') return r;
    git.heads.set(`vibemachine:${input.base}`, MERGE);
    return { status: 'merged', sha: MERGE };
  };
  const target = new GitTarget({
    resolve: async () => ({ integration: 'github-hq', repo: 'vibemachine', label: 'workspace', git, scrub: (t) => t }),
  });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    pipelineTargets: { git: target },
    pipelineTiming: { minuteMs: 300, abortGraceMs: 2000, sleep: async () => {} },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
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

async function waitFor(id: string): Promise<PipelineRunDetail> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const run = (await call('GET', `/pipeline-runs/${id}`, owner)).body as unknown as PipelineRunDetail;
    const job = run.job_id ? db.repos.jobs.get(run.job_id) : undefined;
    if (TERMINAL.includes(run.status) && (!job || ['succeeded', 'failed', 'cancelled'].includes(job.status))) {
      return run;
    }
    if (Date.now() > deadline) throw new Error(`run ${id} still ${run.status}: ${JSON.stringify(run.steps)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Starts the release as the controller would, approves the owner's card and waits for the end. */
async function release(pipelineId: string): Promise<PipelineRunDetail> {
  const started = await call('POST', `/pipelines/${pipelineId}/run?project=shop`, ctl, {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const run = started.body as unknown as PipelineRun;
  expect(run.status).toBe('waiting_approval');
  const card = db.repos.inbox
    .list({ status: 'open', type: 'approval' })
    .find((i) => i.gate === 'pipeline' && i.title === 'Run pipeline release?')!;
  expect(card).toBeDefined();
  expect((await call('POST', `/inbox/${card.id}/answer`, ctl, { option: 'approve' })).status).toBe(403);
  expect((await call('POST', `/inbox/${card.id}/answer`, owner, { option: 'approve' })).status).toBe(200);
  return waitFor(run.id);
}

const status = (run: PipelineRunDetail) => Object.fromEntries(run.steps.map((s) => [s.name, s.status]));

describe('release pipeline (VM-1361)', () => {
  it('saves as shipped (manual, approval on); its dry-run reads the version and finds the tag free', async () => {
    const created = await call('POST', '/pipelines', owner, { project: 'shop', yaml: RELEASE_YAML });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ name: 'release', approval: true, triggers: [{ type: 'manual' }] });
    const plan = await call('POST', `/pipelines/${created.body.id as string}/test`, owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['version', 'new-version', 'develop-green', 'merge', 'tag']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('version')).toMatchObject({ status: 'ok', detail: expect.stringContaining('now: 0.5.1') });
    expect(check('develop-green')).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 checks green') });
    expect(check('merge').status).toBe('ok');
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  });

  it('merges develop into main with a merge commit and tags it; the same version again is refused', async () => {
    const p = (await call('POST', '/pipelines', owner, { project: 'shop', yaml: RELEASE_YAML })).body as {
      id: string;
    };
    const first = await release(p.id);
    expect(first.status, JSON.stringify(first.steps)).toBe('succeeded');
    expect(git.merges).toEqual([
      { repo: 'vibemachine', head: 'develop', base: 'main', title: 'Release v0.5.1', noFastForward: true },
    ]);
    expect(git.tagged).toEqual([{ repo: 'vibemachine', name: 'v0.5.1', ref: MERGE, message: 'VibeMachine v0.5.1' }]);
    expect(git.tags.get('vibemachine:v0.5.1')).toBe(MERGE);
    expect(first.logs.version).toContain('package.json version of develop in workspace on github-hq: 0.5.1');

    // develop moves on without a version bump: refused before anything is merged.
    git.heads.set('vibemachine:develop', 'f'.repeat(40));
    const second = await release(p.id);
    expect(second.status).toBe('failed');
    expect(status(second)).toMatchObject({ version: 'succeeded', 'new-version': 'failed' });
    expect(second.steps.find((s) => s.name === 'new-version')!.error).toBe(
      `tag v0.5.1 exists already (at ${MERGE.slice(0, 12)}) in workspace`,
    );
    for (const s of ['develop-green', 'merge', 'tag']) expect(status(second)[s]).not.toBe('succeeded');
    expect(git.merges).toHaveLength(1);
    expect(git.tagged).toHaveLength(1);
  });

  it('a red CI of develop stops the release before the merge', async () => {
    git.checks.set(`vibemachine:${DEV}`, [
      { name: 'gate', state: 'failure', url: null, description: 'exit 1' },
      { name: 'e2e', state: 'pending', url: null, description: '' },
    ]);
    const p = (await call('POST', '/pipelines', owner, { project: 'shop', yaml: RELEASE_YAML })).body as {
      id: string;
    };
    const run = await release(p.id);
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ version: 'succeeded', 'new-version': 'succeeded', 'develop-green': 'failed' });
    expect(run.steps.find((s) => s.name === 'develop-green')!.error).toBe(
      `CI of develop (${DEV.slice(0, 12)}) is not green: failing: gate; still running: e2e`,
    );
    expect(git.merges).toEqual([]);
    expect(git.tagged).toEqual([]);
  });
});
