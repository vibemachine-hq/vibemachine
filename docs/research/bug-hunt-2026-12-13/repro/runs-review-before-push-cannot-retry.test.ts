// VM-1721 bug hunt (runs): `vibem task review` with integrate before the master saw any push of the run branch
// answers per repo `error: VibeMachine has seen no push … run \`vibem run push\` …, then review again` — but the route
// still moves the task to `review` (200). The advised "review again" then cannot merge: the task is no longer
// in_progress, so the route skips integrate and answers a transition error. The task's work silently waits for the
// run-end merge (live: inbox 01M9PBH99P4KXJS54PPXHBC10M, the last dev run's summary).
import type { Project, Run, Task, TaskIntegration } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { ProxyPushAudit } from '../../../../packages/master/src/git/read-proxy.js';
import { recordProxyPush, type PushedRuns } from '../../../../packages/master/src/runs/git-status.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const SHA = 'a1b2c3d4e5f6';
let mdb: MasterDatabase;
let git: FakeGitProvider;
let project: Project;
let app: FastifyInstance;
let tokens: TokenService;

beforeEach(async () => {
  mdb = memoryDb();
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  } as never);
  tokens = new TokenService({ repos: mdb.repos });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
    now: mdb.clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

describe('review before the first push (VM-1603/1715)', () => {
  it('the advised "push, then review again" merges the task', async () => {
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' })!;
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const run = mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
    const token = tokens.create({ scope: `run:${run.id}` }).secret;
    const review = async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/tasks/${task.id}/review`,
        headers: { authorization: `Bearer ${token}` },
        payload: { integrate: [{ repo: 'workspace', sha: SHA }] },
      });
      return { status: res.statusCode, body: res.json() as Task & { integration?: TaskIntegration[] } };
    };
    // 1. No push seen yet.
    const first = await review();
    const msg = first.body.integration?.[0]?.message ?? JSON.stringify(first.body);
    expect(msg).toContain('then review again');
    // 2. The agent pushes through the proxy, as the message says, and reviews again.
    const audit: ProxyPushAudit = {
      run_id: run.id,
      project: project.slug,
      repo: 'workspace',
      updates: [{ ref: `refs/heads/vibem/run-${run.id}`, old: '0'.repeat(40), new: SHA }],
      bytes: 100,
      result: 'ok',
    };
    recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, new Date(mdb.clock()).toISOString());
    const second = await review();
    // Correct: the second review merges (either the first left the task in progress, or a review task merges too).
    expect({ status: second.status, merged: mdb.repos.tasks.get(task.id)!.merged ?? null }).toMatchObject({
      status: 200,
      merged: { workspace: { sha: SHA } },
    });
  });
});
