// VM-2222: CiWorkflowRuns.record() keeps one event per GitHub run id. "Re-run failed jobs" keeps the run's id and only
// raises its attempt (CiRunInfo `attempt`; `ciJobs`: "the jobs of a run's latest attempt"). So after a red nightly that
// is run again and turns green, the success is dropped: the pipeline with `{type: ci, conclusion: success}` never starts.
// Expected: SPEC §17.45.3 `ci`: "a CI workflow run of the project's repos completed", with `conclusion` success; it did.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { GitProvider, WorkflowRunInfo } from '../../../../packages/shared/src/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { CiWorkflowRuns, WORKFLOW_RUN_EVENT } from '../../../../packages/master/src/git/ci-workflow-runs.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-12-13T02:00:00.000Z');
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
let clock: number;
let db: MasterDatabase;
let projectId: string;
let host: WorkflowRunInfo[];
let ci: CiWorkflowRuns;
let triggers: PipelineTriggers;

beforeEach(() => {
  clock = NOW;
  db = memoryDb(NOW);
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  db.repos.repos.create({
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://github.com/octo/shop.git',
    default_branch: 'develop',
    provider_access: true,
  } as never);
  const pipelines = new PipelineService({ repos: db.repos });
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  const runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => clock });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => clock });
  pipelines.create(
    {
      project: 'shop',
      yaml: `
name: promote
triggers: [{type: ci, workflow: nightly.yml, branch: develop, conclusion: success}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    { actor: 'owner', project: null, kind: 'owner' },
  );
  host = [];
  const github = { name: 'github', workflowRuns: async () => host } as unknown as GitProvider;
  ci = new CiWorkflowRuns({
    repos: db.repos,
    events: new EventBus({ repos: db.repos, now: () => clock }),
    gitFor: { forProject: () => github },
    now: () => clock,
  });
});
afterEach(() => db.close());

const nightly = (id: string, conclusion: string, min: number): WorkflowRunInfo => ({
  id,
  event: 'schedule',
  name: 'Nightly',
  file: 'nightly.yml',
  branch: 'develop',
  sha: 'f'.repeat(40),
  conclusion,
  url: `https://github.com/octo/shop/actions/runs/${id}`,
  completed_at: at(min),
  failed_jobs: [],
});

/** The host reports one state after another, each read by two polls; the conclusions recorded and the runs started. */
async function nights(...states: WorkflowRunInfo[]) {
  for (const s of states) {
    host = [s, ...host.filter((r) => r.id !== s.id)];
    clock = Date.parse(s.completed_at) + 60_000;
    await ci.poll();
    await ci.poll();
  }
  const events = db.repos.events.list({ type: WORKFLOW_RUN_EVENT, project_id: projectId, order: 'asc' });
  return {
    recorded: events.map((e) => (e.data as { conclusion: string }).conclusion),
    started: events.flatMap((e) => triggers.onEvent(e)).length,
  };
}

it('control: a red nightly and a green new one start the pipeline once', async () => {
  expect(await nights(nightly('41', 'failure', 30), nightly('42', 'success', 60))).toEqual({
    recorded: ['failure', 'success'],
    started: 1,
  });
});

it('a red nightly whose failed jobs are run again and pass starts the pipeline', async () => {
  expect(await nights(nightly('41', 'failure', 30), nightly('41', 'success', 60))).toEqual({
    recorded: ['failure', 'success'],
    started: 1,
  });
});
