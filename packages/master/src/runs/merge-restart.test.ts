// VM-2012 (found by VM-1993, finding S1): a master restart between a run's end and its queued run-end merge. The
// restarted master queues it again: runs marked `stamps.merge_pending` and recently ended runs with work and no merge
// outcome event (SPEC §6.5, task 52).
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { unmergedReview } from '../tasks/test-scope.js';
import { memoryDb } from '../../test/db.js';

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
  const merges = (
    app as unknown as {
      runMerges?: { settled(): Promise<void>; afterRun(r: Run): Promise<unknown>; recoverPending(): number };
    }
  ).runMerges;
  expect(merges, 'the master has a merge service').toBeDefined();
  await merges!.settled();
  return { git, project, task, created, branch, merges: merges! };
}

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

it('a merge marked pending on its run (an approved held merge) is queued again and the mark cleared', async () => {
  const { git, created, branch, merges } = await restartedMaster();
  await merges.settled();
  const before = git.merges.length;
  mdb.repos.runs.update(created.id, {
    stamps: {
      merge_pending: [{ id: 'x1', at: new Date().toISOString(), repos: ['workspace'], allow: [], approved: true }],
    },
  });
  expect(merges.recoverPending()).toBe(1);
  await merges.settled();
  expect(git.merges.slice(before).map((m) => m.head)).toEqual([branch]);
  expect(mdb.repos.runs.get(created.id)?.stamps.merge_pending).toBeUndefined();
  // Nothing left to queue: the unmarked run has its outcome event now.
  expect(merges.recoverPending()).toBe(0);
});
