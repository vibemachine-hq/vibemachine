/**
 * VM-1993: `deployed:<KEY>@<pipeline>` fires on a pipeline run that deployed a commit from before the task's merge:
 * the check takes `coalesce(started_at, created_at)`, so a run triggered earlier (its commit fixed then) that waited for
 * approval/its window/the queue, or a rerun of an old run (same trigger and commit), counts once it starts after done.
 * Expected: SPEC §4.3 Follow-ups "do X once Y ... was deployed"; `deployed:<KEY>@<pipeline>` = a run of the pipeline
 * after the task was done (VM-991), i.e. one that deploys the merged work, not an older commit.
 */
import type { Pipeline, PipelineRun, PipelineRunTrigger } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { FollowupService } from '../../../../packages/master/src/tasks/followups.js';
import { TaskService, type TaskActor } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const OLD = 'o'.repeat(12); // merge_to head when the earlier merge triggered the deploy (08:00)
const NEW = 'n'.repeat(12); // the task's merge commit (09:30)
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const who: TaskActor = { kind: 'controller', actor: 'controller:test' };
let mdb: MasterDatabase;
let clock: number;
let projectId: string;
let runs: PipelineRunService;
let followups: FollowupService;
let prod: Pipeline;

beforeEach(() => {
  // DB rows are stamped from 08:00 on (the fake DB clock advances 1 s per row).
  mdb = memoryDb(Date.parse('2026-12-07T08:00:00.000Z'));
  clock = Date.parse('2026-12-07T08:00:00.000Z');
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  const pipelines = new PipelineService({ repos: mdb.repos });
  const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
  runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {}, now: () => clock });
  followups = new FollowupService({ db: mdb, tasks, events });
  prod = mdb.repos.pipelines.create({
    project_id: projectId,
    name: 'prod',
    triggers: [{ type: 'merge', repo: 'workspace' }],
    rules: {},
    vars: {},
    secrets: [],
    steps: [{ name: 'deploy', target: { node: {} }, run: './deploy.sh' }],
    rollback_steps: [],
    approval: true,
    created_by: 'owner',
  } as never);
});
afterEach(() => mdb.close());

const mergeTrigger = (sha: string): PipelineRunTrigger => ({
  type: 'merge',
  event_seq: 1,
  ref: 'main',
  sha,
  data: { repo: 'workspace' },
});

/** The task: merged at 09:30 (its merge commit NEW), verified and done at 10:00. */
function doneTask() {
  const t = mdb.repos.tasks.create({ project_id: projectId, title: 'Base', created_by: 'owner', status: 'done' });
  return mdb.repos.tasks.update(t.id, {
    done_at: '2026-12-07T10:00:00.000Z',
    merged: { workspace: { sha: NEW, at: '2026-12-07T09:30:00.000Z', run_id: 'r', base: 'main', paths: [] } },
  } as never)!;
}

/** What the pipeline_run job writes when it runs the run at `startedAt` and it succeeds (executor.execute). */
function execute(run: PipelineRun, startedAt: string): PipelineRun {
  mdb.repos.pipelineRuns.update(run.id, { status: 'running', started_at: startedAt }, ['queued']);
  return mdb.repos.pipelineRuns.update(run.id, { status: 'succeeded', ended_at: startedAt })!;
}

describe('VM-1993 deployed:<KEY>@<pipeline> and the deployed commit', () => {
  it('a deploy of an older commit that waited for approval does not fire the follow-up', () => {
    // 08:00: an earlier merge (OLD) triggers prod; it waits for the owner's approval.
    const waiting = runs.start(prod, { trigger: mergeTrigger(OLD), vars: {}, from: 0, copied: [], actor: 'trigger:merge', approval: true });
    expect(waiting.status).toBe('waiting_approval');
    const base = doneTask();
    const { followup } = followups.create(projectId, { title: 'Turn the flag on', when: `deployed:${base.key}@prod` }, who);
    // 11:00: the owner approves the old run; it deploys OLD, which lacks the task's merge NEW.
    clock = Date.parse('2026-12-07T11:00:00.000Z');
    const approved = runs.decide(waiting.id, true, 'owner')!;
    const deployed = execute(approved, '2026-12-07T11:00:00.000Z');
    expect(deployed.trigger.sha).toBe(OLD);
    expect(followups.check(projectId).map((f) => f.id)).toEqual([]);
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('waiting');
  });

  it('a rerun of an old deploy (same trigger and commit) does not fire the follow-up', () => {
    // 08:00: a deploy of OLD that failed.
    const old = runs.start(prod, { trigger: mergeTrigger(OLD), vars: {}, from: 0, copied: [], actor: 'trigger:merge' });
    mdb.repos.pipelineRuns.update(old.id, { status: 'failed', ended_at: '2026-12-07T08:05:00.000Z' });
    const base = doneTask();
    const { followup } = followups.create(projectId, { title: 'Turn the flag on', when: `deployed:${base.key}@prod` }, who);
    // 11:00: the owner reruns it; the rerun deploys OLD again.
    clock = Date.parse('2026-12-07T11:00:00.000Z');
    const rerun = runs.rerun(old.id, undefined, owner);
    const deployed = execute(rerun, '2026-12-07T11:00:00.000Z');
    expect(deployed.trigger.sha).toBe(OLD);
    expect(followups.check(projectId).map((f) => f.id)).toEqual([]);
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('waiting');
  });
});
