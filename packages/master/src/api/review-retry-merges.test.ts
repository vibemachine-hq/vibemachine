// VM-1772 (from the VM-1721 bug hunt repro): a review with integrate before the master saw a push moves the task to
// review unmerged; the advised "push, then review again" by the run holding the task merges it (a repeated review
// merges what is not merged yet instead of answering a transition error).
import type { Project, Run, Task, TaskIntegration } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { ProxyPushAudit } from '../git/read-proxy.js';
import { recordProxyPush, type PushedRuns } from '../runs/git-status.js';
import { memoryDb } from '../../test/db.js';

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
    recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, new Date(mdb.clock!()).toISOString());
    const second = await review();
    // Correct: the second review merges (either the first left the task in progress, or a review task merges too).
    expect({ status: second.status, merged: mdb.repos.tasks.get(task.id)!.merged ?? null }).toMatchObject({
      status: 200,
      merged: { workspace: { sha: SHA } },
    });
  });
});

describe('review with integrate of a task another run holds (VM-1893)', () => {
  it.each([false, true])('refuses another branch before merging (stale listing %s, VM-2021)', async (stale) => {
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Held' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' })!;
    const devRun = (taskIds: string[]) => {
      const r = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: taskIds,
      } as never);
      return mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
    };
    const other = devRun(stale ? [task.id] : []);
    const holder = devRun([task.id]);
    // The other run pushed its branch: without the claim check its review would merge it.
    const audit: ProxyPushAudit = {
      run_id: other.id,
      project: project.slug,
      repo: 'workspace',
      updates: [{ ref: `refs/heads/vibem/run-${other.id}`, old: '0'.repeat(40), new: SHA }],
      bytes: 100,
      result: 'ok',
    };
    recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, new Date(mdb.clock!()).toISOString());
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/review`,
      headers: { authorization: `Bearer ${tokens.create({ scope: `run:${other.id}` }).secret}` },
      payload: { integrate: [{ repo: 'workspace', sha: SHA }] },
    });
    expect(res.statusCode).toBe(409);
    const error = (res.json() as { error: { code: string; message: string; details: { run_id: string } } }).error;
    expect(error.code).toBe('taken_by_run');
    expect(error.details.run_id).toBe(holder.id);
    const after = mdb.repos.tasks.get(task.id)!;
    expect(after.status).toBe('in_progress');
    expect(after.merged ?? null).toBeNull();
  });
});
