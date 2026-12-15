// VM-1993: the run-end merge lives only in MergeService's in-memory queue (dispatch.ts onExit → mergeEnded →
// `void merges.afterRun(run)` after runs.end() already wrote `succeeded`). A master restart between the end and the
// merge (a self-update, a deploy, an OOM kill) drops it: nothing at startup merges an ended run's branch again, and a
// node that resends the exit is ignored (the run already ended). Expected (SPEC §6.5, task 52): "after a run ended with
// work (succeeded, stopped, limited), every project repo with commits on the run branch the node pushed is merged".
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { unmergedReview } from '../../../../packages/master/src/tasks/test-scope.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  mdb.close();
});

async function restartedMaster() {
  mdb = memoryDb();
  // No real fetch for the secret scan (the fake remote does not exist).
  mdb.repos.config.put({ security: { secret_scan: 'off' } } as never);
  const git = new FakeGitProvider();
  await git.createRepo({ name: 'alpha-workspace' } as never);
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: git.repos.get('alpha-workspace')!.cloneUrl,
  } as never);
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
  mdb.repos.tasks.update(task.id, { status: 'review' });
  // What the previous master process left: run.exit handled (run ended `succeeded`, branch and commits recorded by
  // onExit), then the process died before the queued merge ran — no run.merged / run.merge_* event.
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    node_id: node.id,
    task_ids: [task.id],
  } as never) as Run;
  const branch = `vibem/run-${created.id}`;
  mdb.repos.runs.update(created.id, {
    status: 'succeeded',
    reason: 'agent finished',
    started_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    ended_at: new Date(Date.now() - 60_000).toISOString(),
    branches: { workspace: branch },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'feature' }],
  } as never);

  // The master starts again on that database.
  const tokens = new TokenService({ repos: mdb.repos });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  await app.ready();
  const merges = (app as unknown as { runMerges?: { settled(): Promise<void>; afterRun(r: Run): Promise<unknown> } })
    .runMerges;
  expect(merges, 'the master has a merge service').toBeDefined();
  await merges!.settled();
  return { git, project, task, created, branch, merges: merges! };
}

it('control: the restarted master merges that run when asked (the fixture is mergeable)', async () => {
  const { git, created, branch, merges } = await restartedMaster();
  await merges.afterRun(mdb.repos.runs.get(created.id) as Run);
  expect(git.merges.map((m) => m.head)).toEqual([branch]);
});

it('a run that ended just before a master restart still gets its run-end merge', async () => {
  const { git, project, task, created, branch } = await restartedMaster();

  // The task looks merged to test runs (its newest run ended `succeeded`, not active, not lost) ...
  expect(unmergedReview(mdb.repos, project.id, Date.now()).has(task.id)).toBe(false);
  // ... so its branch must reach merge_to (or at least a merge outcome must be recorded for the run).
  const outcomes = mdb.repos.events
    .list({ project_id: project.id })
    .filter((e) => e.run_id === created.id && /^run\.merge/.test(e.type))
    .map((e) => e.type);
  expect({ merged: git.merges.map((m) => m.head), outcomes }).toEqual({
    merged: [branch],
    outcomes: ['run.merged'],
  });
});
