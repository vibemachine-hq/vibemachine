// VM-1993 (race-): companion of race-stale-claim.test.ts on the per-task merge. A dev run that was steered off a task
// (a test run rejected it) still lists it in task_ids; after another dev run took the task, the old run's
// `vibem task review` with integrate passes the claim check (VM-1893 runs it first, but task_ids exempts the run) and
// merges the OLD run's branch into merge_to as the task's work, while the new holder is still reworking it.
// Expected (VM-1893 / VM-1772 acceptance 4: "Handoff, review and merge of a task held by another run … answer 409
// naming the holder"; API.md: "a review with integrate is refused before anything merges").
import type { Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { ProxyPushAudit } from '../../../../packages/master/src/git/read-proxy.js';
import { recordProxyPush, type PushedRuns } from '../../../../packages/master/src/runs/git-status.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const OLD_SHA = 'a1b2c3d4e5f6';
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

it("a steered-off run's review with integrate merges nothing for the task another run now holds", async () => {
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Rejected once, being reworked' } as never) as Task;
  // D built T earlier (the rejection put T back to ready; D went on with other work and still lists T).
  const d = devRun([t.id]);
  // E took T and reworks it.
  const e = devRun([t.id]);
  mdb.repos.tasks.update(t.id, { status: 'in_progress', attempts: 1 } as never);
  // D pushed its run branch (its old version of T plus its later work).
  const audit: ProxyPushAudit = {
    run_id: d.id,
    project: project.slug,
    repo: 'workspace',
    updates: [{ ref: `refs/heads/vibem/run-${d.id}`, old: '0'.repeat(40), new: OLD_SHA }],
    bytes: 100,
    result: 'ok',
  };
  recordProxyPush(mdb.repos.runs as unknown as PushedRuns, audit, new Date(mdb.clock!()).toISOString());
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/tasks/${t.id}/review`,
    headers: { authorization: `Bearer ${tokens.create({ scope: `run:${d.id}` }).secret}` },
    payload: { integrate: [{ repo: 'workspace', sha: OLD_SHA }] },
  });
  const after = mdb.repos.tasks.get(t.id)!;
  expect({
    status: res.statusCode,
    holder: (res.json() as { error?: { details?: { run_id?: string } } }).error?.details?.run_id ?? null,
    task: after.status,
    merged_by: after.merged?.workspace?.run_id ?? null,
  }).toEqual({ status: 409, holder: e.id, task: 'in_progress', merged_by: null });
});
