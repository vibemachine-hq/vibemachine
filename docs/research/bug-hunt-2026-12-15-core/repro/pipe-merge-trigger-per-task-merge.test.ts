/**
 * VM-1993: a pipeline `merge` trigger never fires for work merged on review (per-task merge, work cycle v2): the
 * review publishes only `task.merged`, the run end publishes `run.merged` with `up_to_date` (refused by realMerge) and
 * `run.integrated` (not a trigger event); the built-in server's own merges publish no `repo.pushed`.
 * Expected: SPEC §17.45.3 `merge` fires when "a repo's merge branch moved" (VibeMachine's own merges included);
 * SPEC §6.5 / DECISIONS VM-1603: "deploy after merges" still fires once per run.
 */
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const SHA = 'a1b2c3d4e5f6';
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
let mdb: MasterDatabase;
let git: FakeGitProvider;
let project: Project;
let merges: MergeService;
let triggers: PipelineTriggers;
let pipelines: PipelineService;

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
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks: new TaskService({ db: mdb, events }),
    events,
    changedPaths: async (repo, _branch, sha) => [`${repo.name}/${sha.slice(0, 4)}.ts`],
    secretScan: async () => ({ merge: true }),
  });
  pipelines = new PipelineService({ repos: mdb.repos });
  const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
  const runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {} });
  triggers = new PipelineTriggers({ repos: mdb.repos, runs });
});
afterEach(() => mdb.close());

function devRun(taskIds: string[]): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: 'running',
    branches: { workspace: `vibem/run-${r.id}` },
    commits: [{ repo: 'workspace', sha: SHA, message: 'work' }],
  } as never) as Run;
}

function startedTask(title: string): Task {
  const t = mdb.repos.tasks.create({ project_id: project.id, title } as never);
  return mdb.repos.tasks.update(t.id, { status: 'in_progress' })!;
}

/** The pipelines' outbox consumer: every stored event since `after`, in order. */
function consume(after: number): number {
  let started = 0;
  for (const e of mdb.repos.events.list({ after_seq: after, order: 'asc', limit: 1000 })) {
    started += triggers.onEvent(e).length;
  }
  return started;
}
const lastSeq = () => mdb.repos.events.list({ order: 'desc', limit: 1 })[0]?.seq ?? 0;

describe('VM-1993 merge trigger and the per-task merge on review', () => {
  it('a deploy-on-merge pipeline starts once for a run whose task merged into merge_to on review', async () => {
    pipelines.create(
      {
        project: 'p',
        yaml: `
name: deploy-dev
triggers: [{type: merge, repo: workspace}]
steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`,
      },
      owner,
    );
    // Control: a run whose work merges at its end (no review merge) starts the pipeline.
    const before = lastSeq();
    const old = devRun([startedTask('Old style').id]);
    git.mergeOutcomes.set(`p-workspace:vibem/run-${old.id}`, { status: 'merged', sha: 'c0ffee000001' });
    await merges.afterRun(mdb.repos.runs.update(old.id, { status: 'succeeded' } as never) as Run);
    const control = consume(before);

    // Work cycle v2: the task's commit merges into main on review; the run end finds nothing left (up_to_date).
    const from = lastSeq();
    const task = startedTask('Feature');
    const run = devRun([task.id]);
    const integration = await merges.integrateTask(run, task, [{ repo: 'workspace', sha: SHA }]);
    expect(integration[0]).toMatchObject({ repo: 'workspace', status: 'merged' });
    git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'up_to_date' });
    await merges.afterRun(mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run);
    const types = mdb.repos.events.list({ after_seq: from, order: 'asc', limit: 100 }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['task.merged', 'run.merged', 'run.integrated']));
    const v2 = consume(from);

    expect({ control, v2 }).toEqual({ control: 1, v2: 1 });
  });
});
