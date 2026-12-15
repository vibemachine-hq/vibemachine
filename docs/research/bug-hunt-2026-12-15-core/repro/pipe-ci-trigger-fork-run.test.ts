/**
 * VM-1993: a pipeline `ci` trigger fires on an untrusted CI run (a fork's pull request whose branch is named like the
 * trigger's branch); the run's node steps then check out and run the fork's commit with the pipeline's env/secrets.
 * Expected: a fork pull request's run is untrusted (SPEC §6.5 "Trusted CI output", VM-1538: only push/schedule/
 * workflow_dispatch runs of the repo's own code on protected refs are trusted; the CI intake applies the same rule).
 */
import type { GitProvider, Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { CiWorkflowRuns, WORKFLOW_RUN_EVENT } from '../../../../packages/master/src/git/ci-workflow-runs.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { stepCheckout } from '../../../../packages/master/src/pipelines/targets/node.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-12-15T09:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const FORK_SHA = 'a'.repeat(40);
let db: MasterDatabase;
let repo: Repo;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let ci: CiWorkflowRuns;

beforeEach(() => {
  db = memoryDb(NOW);
  const projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  repo = db.repos.repos.create({
    project_id: projectId,
    name: 'app',
    role: 'workspace',
    remote: 'https://github.com/octo/shop.git',
    default_branch: 'main',
    provider_access: true,
  } as never);
  const bus = new EventBus({ repos: db.repos, now: () => NOW });
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  const runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => NOW });
  const github = { name: 'github' } as unknown as GitProvider;
  ci = new CiWorkflowRuns({ repos: db.repos, events: bus, gitFor: { forProject: () => github }, now: () => NOW });
});
afterEach(() => db.close());

describe('VM-1993 pipeline ci trigger and untrusted CI runs', () => {
  it('a fork pull request run named like the trigger branch starts no deploy of the fork commit', async () => {
    // "Deploy when CI on main is green": a node step that runs the checked-out tree's deploy script.
    pipelines.create(
      {
        project: 'shop',
        yaml: `
name: deploy
triggers: [{type: ci, workflow: CI, branch: main, conclusion: success}]
steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`,
      },
      owner,
    );
    // GitHub's workflow_run webhook for a pull_request run from the fork mallory/shop, whose own branch is called
    // `main` (head_branch is the fork's branch name, head_sha the fork's commit, the workflow name comes from the PR).
    const payload = {
      action: 'completed',
      repository: { full_name: 'octo/shop' },
      workflow_run: {
        id: 77,
        name: 'CI',
        path: '.github/workflows/ci.yml',
        event: 'pull_request',
        head_branch: 'main',
        head_sha: FORK_SHA,
        head_repository: { full_name: 'mallory/shop' },
        repository: { full_name: 'octo/shop' },
        conclusion: 'success',
        html_url: 'https://github.com/octo/shop/actions/runs/77',
        updated_at: new Date(NOW).toISOString(),
      },
    };
    await ci.fromWebhook(repo, payload);
    const started = db.repos.events
      .list({ type: WORKFLOW_RUN_EVENT, project_id: repo.project_id })
      .flatMap((e) => triggers.onEvent(e));
    // What the deploy step (node target, no ref of its own) would check out for each started run.
    const checkouts = started.map((r) => stepCheckout({} as never, r.trigger, undefined));
    expect({ started: started.length, checkouts }).toEqual({ started: 0, checkouts: [] });
  });
});
