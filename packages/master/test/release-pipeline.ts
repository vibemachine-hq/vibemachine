/**
 * A master with the release pipelines (tasks VM-1361, VM-1388: docs/pipelines/release.yaml and nightly-promote.yaml)
 * whose git steps act on a given provider and repo: the unit test passes the fake provider, the Gitea IT a real Gitea.
 * `release()` starts a run as the controller would, approves the owner's card (a controller cannot) and waits for the
 * run's end; `promote()` runs nightly-promote (no approval) to its end.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitProvider, PipelineRun, PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { expect } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { GitTarget } from '../src/pipelines/targets/git.js';
import { memoryDb } from './db.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
export const RELEASE_YAML = readFileSync(join(ROOT, 'docs/pipelines/release.yaml'), 'utf8');
export const PROMOTE_YAML = readFileSync(join(ROOT, 'docs/pipelines/nightly-promote.yaml'), 'utf8');
export const DISPATCH_YAML = readFileSync(join(ROOT, 'docs/pipelines/nightly-dispatch.yaml'), 'utf8');
export const NIGHTLY_YAML = readFileSync(join(ROOT, 'docs/pipelines/release-nightly.yaml'), 'utf8');
export const SET_VERSION_YAML = readFileSync(join(ROOT, 'docs/pipelines/set-version.yaml'), 'utf8');
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'skipped', 'rejected'];

/** The files that carry the version (release.yaml's next-version and set-version.yaml's step, VM-1479) at `v`. */
export function versionFiles(v: string, name = 'vibemachine'): { path: string; content: string }[] {
  return [
    { path: 'package.json', content: `{\n  "name": "${name}",\n  "version": "${v}"\n}\n` },
    ...['shared', 'agent-adapters', 'node', 'master', 'cli', 'web'].map((p) => ({
      path: `packages/${p}/package.json`,
      content: `{\n  "name": "@vibem/${p}",\n  "version": "${v}"\n}\n`,
    })),
    { path: 'packages/shared/src/constants.ts', content: `export const VERSION = '${v}';\n` },
  ];
}

export interface ReleaseMaster {
  app: FastifyInstance;
  db: MasterDatabase;
  owner: string;
  call(
    method: string,
    url: string,
    token: string,
    payload?: object,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Adds docs/pipelines/release.yaml (or another pipeline) to the project as shipped; its id. */
  addRelease(yaml?: string): Promise<string>;
  /** One approved run of the release (or another pipeline with approval: `name`, `vars`) to its end. */
  release(pipelineId: string, opts?: { name?: string; vars?: Record<string, string> }): Promise<PipelineRunDetail>;
  /** One run of nightly-promote (started by hand, no approval) to its end. */
  promote(pipelineId: string): Promise<PipelineRunDetail>;
  close(): Promise<void>;
}

export async function releaseMaster(opts: { git: GitProvider; repo: string }): Promise<ReleaseMaster> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  const target = new GitTarget({
    resolve: async () => ({
      integration: 'repo-host',
      repo: opts.repo,
      label: 'workspace',
      git: opts.git,
      scrub: (t) => t,
    }),
    // wait_ci (VM-1846): the fake's runs move along on reads; no 30 s polls.
    pollMs: 1,
  });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    pipelineTargets: { git: target },
    pipelineTiming: { minuteMs: 300, abortGraceMs: 2000, sleep: async () => {} },
  });
  await app.ready();

  const call: ReleaseMaster['call'] = async (method, url, token, payload) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };

  const waitFor = async (id: string): Promise<PipelineRunDetail> => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const run = (await call('GET', `/pipeline-runs/${id}`, owner)).body as unknown as PipelineRunDetail;
      const job = run.job_id ? db.repos.jobs.get(run.job_id) : undefined;
      if (TERMINAL.includes(run.status) && (!job || ['succeeded', 'failed', 'cancelled'].includes(job.status))) {
        return run;
      }
      if (Date.now() > deadline) throw new Error(`run ${id} still ${run.status}: ${JSON.stringify(run.steps)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  return {
    app,
    db,
    owner,
    call,
    async addRelease(yaml = RELEASE_YAML) {
      const created = await call('POST', '/pipelines', owner, { project: 'shop', yaml });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.id as string;
    },
    async release(pipelineId, { name = 'release', vars } = {}) {
      const started = await call('POST', `/pipelines/${pipelineId}/run?project=shop`, ctl, vars ? { vars } : {});
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const run = started.body as unknown as PipelineRun;
      expect(run.status).toBe('waiting_approval');
      const card = db.repos.inbox
        .list({ status: 'open', type: 'approval' })
        .find((i) => i.gate === 'pipeline' && i.title === `Run pipeline ${name}?`);
      expect(card).toBeDefined();
      expect((await call('POST', `/inbox/${card!.id}/answer`, ctl, { option: 'approve' })).status).toBe(403);
      expect((await call('POST', `/inbox/${card!.id}/answer`, owner, { option: 'approve' })).status).toBe(200);
      return waitFor(run.id);
    },
    async promote(pipelineId) {
      const started = await call('POST', `/pipelines/${pipelineId}/run?project=shop`, ctl, {});
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      return waitFor((started.body as unknown as PipelineRun).id);
    },
    async close() {
      await app.close();
      db.close();
    },
  };
}

/** Each step's status by name. */
export const stepStatus = (run: PipelineRunDetail) => Object.fromEntries(run.steps.map((s) => [s.name, s.status]));
