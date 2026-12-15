/**
 * VM-1993: a re-run of a CI workflow run (GitHub keeps the run id and counts `run_attempt` up) is never recorded:
 * CiWorkflowRuns.record skips any run id it stored before, so the green second attempt of a red Nightly publishes no
 * `git.workflow_run` — `ci` pipeline triggers (nightly-promote) and `ci:` chat follow-ups never see it.
 * Expected: SPEC §17.45.3 `ci {workflow, branch?, conclusion?}` "a CI workflow run of the project's repos completed";
 * VM-1845 "fires once per completed workflow run"; SPEC §10 ci_finished "the first run … that completes after it was set".
 */
import type { ChatRequestFollowUpSpec, GitProvider, Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { CiWorkflowRuns, WORKFLOW_RUN_EVENT } from '../../../../packages/master/src/git/ci-workflow-runs.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const T0 = Date.parse('2026-12-15T02:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const SHA = 'd'.repeat(40);
let db: MasterDatabase;
let repo: Repo;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let ci: CiWorkflowRuns;
let clock: number;

beforeEach(() => {
  clock = T0;
  db = memoryDb(T0);
  const projectId = db.repos.projects.create({ slug: 'vm', name: 'VibeMachine' }).id;
  repo = db.repos.repos.create({
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://github.com/octo/vm.git',
    default_branch: 'develop',
    provider_access: true,
  } as never);
  const bus = new EventBus({ repos: db.repos, now: () => clock });
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  const runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => clock });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => clock });
  const github = { name: 'github' } as unknown as GitProvider;
  ci = new CiWorkflowRuns({ repos: db.repos, events: bus, gitFor: { forProject: () => github }, now: () => clock });
});
afterEach(() => db.close());

/** GitHub's workflow_run webhook (completed) for run 42 of the Nightly on develop, attempt `attempt`. */
const nightly = (attempt: number, conclusion: string, at: string) => ({
  action: 'completed',
  repository: { full_name: 'octo/vm' },
  workflow_run: {
    id: 42,
    run_attempt: attempt,
    name: 'Nightly',
    path: '.github/workflows/nightly.yml',
    event: 'schedule',
    head_branch: 'develop',
    head_sha: SHA,
    head_repository: { full_name: 'octo/vm' },
    conclusion,
    html_url: 'https://github.com/octo/vm/actions/runs/42',
    updated_at: at,
  },
});

describe('VM-1993 CI re-runs (same run id, next attempt)', () => {
  it('the green re-run of a red Nightly starts nightly-promote and fires a waiting ci: follow-up', async () => {
    pipelines.create(
      {
        project: 'vm',
        yaml: `
name: nightly-promote
triggers: [{type: ci, workflow: nightly.yml, branch: develop, conclusion: success}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
      },
      owner,
    );
    // 02:00 the Nightly fails (attempt 1); the owner re-runs its failed jobs and a controller waits for it.
    await ci.fromWebhook(repo, nightly(1, 'failure', '2026-12-15T02:00:00.000Z'));
    clock = Date.parse('2026-12-15T02:10:00.000Z');
    const followUpCreated = new Date(clock).toISOString();
    // 02:40 attempt 2 of the same run ends green.
    clock = Date.parse('2026-12-15T02:40:00.000Z');
    await ci.fromWebhook(repo, nightly(2, 'success', '2026-12-15T02:40:00.000Z'));

    const events = db.repos.events.list({ type: WORKFLOW_RUN_EVENT, project_id: repo.project_id, order: 'asc' });
    const started = events.flatMap((e) => triggers.onEvent(e)).length;
    const followUps = new ChatFollowUps({ repos: db.repos, now: () => clock });
    const spec: ChatRequestFollowUpSpec = {
      when: { on: 'ci_finished', workflow: 'nightly.yml', branch: 'develop' },
      instruction: 'promote and release',
    } as ChatRequestFollowUpSpec;
    const fired = followUps.outcome(spec, followUpCreated, repo.project_id);
    expect({
      conclusions: events.map((e) => (e.data as { conclusion: string }).conclusion),
      started,
      follow_up: fired?.met ?? null,
    }).toEqual({ conclusions: ['failure', 'success'], started: 1, follow_up: true });
  });
});
