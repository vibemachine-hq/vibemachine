// VM-2469: "Re-run failed jobs" on GitHub keeps the run's id and raises its attempt. A red nightly that is run again and
// turns green is another completion: it is recorded, and what waits for its success starts.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { GitProvider, WorkflowRunInfo } from '@vibem/shared';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { CiWorkflowRuns, WORKFLOW_RUN_EVENT } from '../src/git/ci-workflow-runs.js';
import { JobService } from '../src/jobs/index.js';
import { PipelineRunService } from '../src/pipelines/executor.js';
import { PipelineService } from '../src/pipelines/service.js';
import { PipelineTriggers } from '../src/pipelines/triggers.js';
import { memoryDb } from './db.js';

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

const nightly = (id: string, conclusion: string, min: number, attempt?: number): WorkflowRunInfo => ({
  id,
  ...(attempt ? { attempt } : {}),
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

it.each([
  ['the same conclusion on the next attempt is recorded', [1, 'failure'], [2, 'failure'], ['failure', 'failure']],
  ['a run recorded before attempts were known counts as recorded', [undefined, 'success'], [1, 'success'], ['success']],
  ['its rerun is told apart by the conclusion', [undefined, 'failure'], [2, 'success'], ['failure', 'success']],
  ['another time alone is no rerun', [undefined, 'success'], [undefined, 'success'], ['success']],
  ['a late report of an older attempt is dropped', [2, 'success'], [1, 'failure'], ['success']],
] as const)('%s', async (_name, first, second, recorded) => {
  const runs = [nightly('41', first[1], 30, first[0]), nightly('41', second[1], 60, second[0])];
  expect((await nights(...runs)).recorded).toEqual(recorded);
});

it('an attempt seen by the webhook and the poll is recorded once', async () => {
  await nights(nightly('41', 'failure', 30, 1));
  const repo = db.repos.repos.list(projectId)[0]!;
  const payload = (attempt: number, conclusion: string) => ({
    action: 'completed',
    repository: { full_name: 'octo/shop' },
    workflow_run: {
      id: 41,
      run_attempt: attempt,
      name: 'Nightly',
      path: '.github/workflows/nightly.yml',
      event: 'schedule',
      head_branch: 'develop',
      head_sha: 'f'.repeat(40),
      head_repository: { full_name: 'octo/shop' },
      conclusion,
      html_url: 'https://github.com/octo/shop/actions/runs/41',
      updated_at: at(60),
    },
  });
  expect(await ci.fromWebhook(repo, payload(1, 'failure'))).toBe(false);
  expect(await ci.fromWebhook(repo, payload(2, 'success'))).toBe(true);
  expect(await nights(nightly('41', 'success', 61, 2))).toEqual({ recorded: ['failure', 'success'], started: 1 });
  const [last] = db.repos.events.list({ type: WORKFLOW_RUN_EVENT, project_id: projectId });
  expect(last!.data).toMatchObject({ host_run_id: '41', attempt: 2 });
  expect(last!.summary).toContain('finished: success on attempt 2');
});
