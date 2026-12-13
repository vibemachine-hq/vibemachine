// VM-1772: one run per task. Parallel test runs verified the same task ("cannot verify a task that is done"), dev
// runs reviewed and merged tasks another run held, and a review before the first push could never be retried.
import type { Project, Run, RunMode, Task, TaskIntegration } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { ProxyPushAudit } from '../src/git/read-proxy.js';
import { recordProxyPush, type PushedRuns } from '../src/runs/git-status.js';
import { memoryDb } from './db.js';

const SHA = 'a1b2c3d4e5f6';
let mdb: MasterDatabase;
let git: FakeGitProvider;
let app: FastifyInstance;
let tokens: TokenService;
let project: Project;
let n = 0;

beforeAll(async () => {
  mdb = memoryDb();
  git = new FakeGitProvider();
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
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(async () => {
  // A project per test: runs and tasks of one test never hold another's.
  const slug = `p${++n}`;
  await git.createRepo({ name: `${slug}-workspace` });
  project = mdb.repos.projects.create({ slug, name: slug.toUpperCase() });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: `http://git.fake/vibem/${slug}-workspace.git`,
  } as never);
});

const run = (mode: RunMode, taskIds: string[] = []) => {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  const updated = mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
  return { run: updated, token: tokens.create({ scope: `run:${r.id}` }).secret };
};
const task = (status: Task['status'], extra: Partial<Task> = {}) => {
  const t = mdb.repos.tasks.create({ project_id: project.id, title: `Task ${++n}`, acceptance: ['works'] } as never);
  return mdb.repos.tasks.update(t.id, { status, ...extra } as never) as Task;
};
const call = async (token: string, method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> & { error?: ErrorBody } };
};
type ErrorBody = { code: string; message: string; details?: { run_id?: string; reason?: string; active?: boolean } };
const next = (token: string) =>
  call(token, 'GET', `/projects/${project.id}/tasks/next`) as Promise<{
    status: number;
    body: { task: Task | null; reason?: string };
  }>;
const tasksOf = (id: string) => mdb.repos.runs.get(id)!.task_ids;

describe('test runs (VM-1772)', () => {
  it('two test runs asking at once never get the same review task, and each verifies only its own', async () => {
    const a = task('review');
    const b = task('review');
    const s1 = run('test');
    const s2 = run('test');
    const [n1, n2] = await Promise.all([next(s1.token), next(s2.token)]);
    const got = [n1.body.task?.id, n2.body.task?.id];
    expect(new Set(got)).toEqual(new Set([a.id, b.id]));
    // The loser of a race on the other's task is told who holds it.
    const theirs = got[1]!;
    const refused = await call(s1.token, 'POST', `/tasks/${theirs}/verify`, { note: 'ok' });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('taken_by_run');
    expect(refused.body.error?.message).toContain(`taken by test run ${s2.run.id}`);
    expect(refused.body.error?.details?.run_id).toBe(s2.run.id);
    // Each verifies its own; parallel verifies of the two tasks both pass.
    const [v1, v2] = await Promise.all([
      call(s1.token, 'POST', `/tasks/${got[0]}/verify`, { note: 'ok' }),
      call(s2.token, 'POST', `/tasks/${got[1]}/verify`, { note: 'ok' }),
    ]);
    expect([v1.status, v2.status]).toEqual([200, 200]);
  });

  it('claims hold with one test session configured too (a controller may start a second)', async () => {
    const a = task('review');
    const s1 = run('test');
    const s2 = run('test');
    expect((await next(s1.token)).body.task?.id).toBe(a.id);
    const second = await next(s2.token);
    expect(second.body.task).toBeNull();
    expect(second.body.reason).toContain('held by another test session');
  });

  it('a repeated verify by the holder answers ok with the task as it is', async () => {
    const a = task('review');
    const s = run('test');
    expect((await next(s.token)).body.task?.id).toBe(a.id);
    const first = await call(s.token, 'POST', `/tasks/${a.id}/verify`, { note: 'ok' });
    expect(first.status).toBe(200);
    const again = await call(s.token, 'POST', `/tasks/${a.id}/verify`, { note: 'ok' });
    expect(again.status).toBe(200);
    expect(again.body.status).toBe(first.body.status);
    expect(again.body.version).toBe(first.body.version);
  });

  it('a race loser on a task another (ended) run already verified gets "taken by run" and vibem next gives it another', async () => {
    const a = task('review');
    const b = task('review');
    const winner = run('test', [a.id]);
    expect((await call(winner.token, 'POST', `/tasks/${a.id}/verify`, { note: 'ok' })).status).toBe(200);
    mdb.repos.runs.update(winner.run.id, { status: 'succeeded' } as never);
    const loser = run('test');
    const lost = await call(loser.token, 'POST', `/tasks/${a.id}/verify`, { note: 'ok' });
    expect(lost.status).toBe(409);
    expect(lost.body.error?.code).toBe('taken_by_run');
    expect(lost.body.error?.message).toContain(`was taken by test run ${winner.run.id}`);
    expect(lost.body.error?.details?.active).toBe(false);
    expect((await next(loser.token)).body.task?.id).toBe(b.id);
  });
});

describe('dev runs (VM-1772)', () => {
  it('start of a task another dev run started answers "taken by run" and vibem next gives another task', async () => {
    const a = task('ready');
    const b = task('ready');
    const d1 = run('dev');
    const d2 = run('dev');
    expect((await call(d1.token, 'POST', `/tasks/${a.id}/start`, {})).status).toBe(200);
    const lost = await call(d2.token, 'POST', `/tasks/${a.id}/start`, {});
    expect(lost.status).toBe(409);
    expect(lost.body.error?.code).toBe('taken_by_run');
    expect(lost.body.error?.message).toContain(`taken by dev run ${d1.run.id}`);
    expect(lost.body.error?.message).toContain('vibem next');
    expect((await next(d2.token)).body.task?.id).toBe(b.id);
  });

  it('vibem next does not offer a ready task a queued run was started for', async () => {
    const a = task('ready');
    const b = task('ready');
    const queued = run('dev', [a.id]);
    mdb.repos.runs.update(queued.run.id, { status: 'queued' } as never);
    const d = run('dev');
    expect((await next(d.token)).body.task?.id).toBe(b.id);
    // Once that run is at work and the task is ready again (released, rejected), it is anyone's.
    mdb.repos.runs.update(queued.run.id, { status: 'running' } as never);
    mdb.repos.runs.update(d.run.id, { task_ids: [] } as never);
    const d2 = run('dev');
    expect((await next(d2.token)).body.task?.id).toBe(a.id);
  });

  it('handoff, review and merge of a task another run holds answer 409 naming the holder; nothing merges', async () => {
    const a = task('in_progress');
    const holder = run('dev', [a.id]);
    const other = run('dev');
    const handoff = await call(other.token, 'POST', `/tasks/${a.id}/handoff`, { text: 'my work' });
    expect(handoff.status).toBe(409);
    expect(handoff.body.error?.code).toBe('taken_by_run');
    expect(handoff.body.error?.details?.run_id).toBe(holder.run.id);
    expect(mdb.repos.tasks.get(a.id)!.handoff ?? null).toBeNull();
    // Review with a merge of its run branch: refused before anything merges.
    const review = await call(other.token, 'POST', `/tasks/${a.id}/review`, {
      integrate: [{ repo: 'workspace', sha: SHA }],
    });
    expect(review.status).toBe(409);
    expect(review.body.error?.code).toBe('taken_by_run');
    expect(review.body.error?.message).toContain(holder.run.id);
    const plain = await call(other.token, 'POST', `/tasks/${a.id}/review`, {});
    expect(plain.status).toBe(409);
    expect(plain.body.error?.details?.run_id).toBe(holder.run.id);
    const after = mdb.repos.tasks.get(a.id)!;
    expect(after.status).toBe('in_progress');
    expect(after.merged ?? null).toBeNull();
    expect(tasksOf(other.run.id)).not.toContain(a.id);
    // The holder hands over and reviews as usual.
    expect((await call(holder.token, 'POST', `/tasks/${a.id}/handoff`, { text: 'done' })).status).toBe(200);
    expect((await call(holder.token, 'POST', `/tasks/${a.id}/review`, {})).status).toBe(200);
  });

  it('a run may still hand over and review a task it filed itself', async () => {
    const d = run('dev');
    const a = task('in_progress', { created_by: `run:${d.run.id}` } as Partial<Task>);
    run('dev', [a.id]);
    expect((await call(d.token, 'POST', `/tasks/${a.id}/handoff`, { text: 'mine' })).status).toBe(200);
    expect((await call(d.token, 'POST', `/tasks/${a.id}/review`, {})).status).toBe(200);
  });

  it('a test run hands over and verifies a task its dev run still holds', async () => {
    const a = task('review');
    run('dev', [a.id]);
    mdb.repos.tasks.update(a.id, {
      merged: { workspace: { sha: SHA, at: new Date().toISOString(), run_id: 'x', base: 'main', paths: [] } },
    } as never);
    const s = run('test');
    expect((await call(s.token, 'POST', `/tasks/${a.id}/handoff`, { text: 'checked' })).status).toBe(200);
    expect((await call(s.token, 'POST', `/tasks/${a.id}/verify`, { note: 'ok' })).status).toBe(200);
  });

  it('a repeated review by the holder answers ok with the task as it is', async () => {
    const a = task('ready');
    const d = run('dev');
    expect((await call(d.token, 'POST', `/tasks/${a.id}/start`, {})).status).toBe(200);
    const first = await call(d.token, 'POST', `/tasks/${a.id}/review`, {});
    expect(first.status).toBe(200);
    const again = await call(d.token, 'POST', `/tasks/${a.id}/review`, {});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('review');
    expect(again.body.version).toBe(first.body.version);
  });

  it('a review before the first push, repeated after `vibem run push`, merges the task (VM-1721 finding)', async () => {
    const a = task('ready');
    const d = run('dev');
    expect((await call(d.token, 'POST', `/tasks/${a.id}/start`, {})).status).toBe(200);
    const review = () =>
      call(d.token, 'POST', `/tasks/${a.id}/review`, { integrate: [{ repo: 'workspace', sha: SHA }] }) as Promise<{
        status: number;
        body: Task & { integration?: TaskIntegration[] };
      }>;
    const first = await review();
    expect(first.body.integration?.[0]?.message).toContain('then review again');
    const audit: ProxyPushAudit = {
      run_id: d.run.id,
      project: project.slug,
      repo: 'workspace',
      updates: [{ ref: `refs/heads/vibem/run-${d.run.id}`, old: '0'.repeat(40), new: SHA }],
      bytes: 100,
      result: 'ok',
    };
    recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, new Date(mdb.clock!()).toISOString());
    const second = await review();
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('review');
    expect(mdb.repos.tasks.get(a.id)!.merged).toMatchObject({ workspace: { sha: SHA } });
  });
});
