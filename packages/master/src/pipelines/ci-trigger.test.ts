/**
 * `ci` pipeline triggers (VM-1845, part of VM-1747): a completed CI workflow run (`git.workflow_run`, VM-1421) starts
 * the pipelines whose trigger names its workflow (name or file), branch and conclusion — once per run — and projects
 * with such a pipeline are polled for runs without a follow-up waiting.
 */
import { PipelineTrigger, type ActivityEvent, type GitProvider, type WorkflowRunInfo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { CI_TRIGGER_LOOKBACK_MS, CiWorkflowRuns, WORKFLOW_RUN_EVENT } from '../git/ci-workflow-runs.js';
import { JobService } from '../jobs/index.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, triggerMatches, type PipelineCaller } from './service.js';
import { stepCheckout } from './targets/node.js';
import { PipelineTriggers } from './triggers.js';
import { contextOf } from '../automations/service.js';
import { memoryDb } from '../../test/db.js';

const NOW = Date.parse('2026-12-13T09:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const SHA = 'f'.repeat(40);
let db: MasterDatabase;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;
let seq = 7000;

beforeEach(() => {
  db = memoryDb(NOW);
  projectId = db.repos.projects.create({ slug: 'vm', name: 'VibeMachine' }).id;
  db.repos.repos.create({
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://github.com/octo/vm.git',
    default_branch: 'develop',
    provider_access: true,
  } as never);
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  const runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => NOW });
});
afterEach(() => db.close());

/** A `git.workflow_run` event as CiWorkflowRuns.record publishes it. */
const finished = (over: Record<string, unknown> = {}): ActivityEvent =>
  ({
    id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
    seq: ++seq,
    ts: new Date(NOW).toISOString(),
    type: WORKFLOW_RUN_EVENT,
    project_id: projectId,
    actor: 'system',
    summary: 'workspace: Nightly on develop finished: success',
    data: {
      trusted: true,
      repo_id: 'r',
      repo: 'workspace',
      workflow: 'Nightly',
      workflow_file: 'nightly.yml',
      branch: 'develop',
      sha: SHA,
      conclusion: 'success',
      url: 'https://github.com/octo/vm/actions/runs/42',
      completed_at: new Date(NOW).toISOString(),
      failed_jobs: [],
      host_run_id: '42',
      source: 'webhook',
      ...over,
    },
  }) as ActivityEvent;

const promote = (trigger = '{type: ci, workflow: nightly.yml, branch: develop, conclusion: success}') =>
  pipelines.create(
    {
      project: 'vm',
      yaml: `
name: nightly-promote
triggers: [${trigger}, {type: schedule, cron: '0 7 * * *'}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    owner,
  );

describe('the ci trigger', () => {
  it.each([
    ['pull_request', 'fork/vm', 'develop'],
    ['pull_request_target', 'octo/vm', 'develop'],
    ['workflow_run', 'octo/vm', 'develop'],
    ['push', 'fork/vm', 'develop'],
    ['push', 'octo/vm', 'feature'],
    ['', 'octo/vm', 'develop'],
  ] as const)('rejects %s from %s on %s before checkout (VM-2016)', async (event, head, branch) => {
    promote('{type: ci, workflow: Nightly, conclusion: success}');
    const repo = db.repos.repos.getByName(projectId, 'workspace')!;
    const ci = new CiWorkflowRuns({
      repos: db.repos,
      events: new EventBus({ repos: db.repos, now: () => NOW }),
      gitFor: { forProject: () => ({ name: 'github' }) as GitProvider },
    });
    const payload = {
      action: 'completed',
      repository: { full_name: 'octo/vm' },
      workflow_run: {
        id: 77,
        name: 'Nightly',
        event,
        head_branch: branch,
        head_sha: SHA,
        head_repository: { full_name: head },
        conclusion: 'success',
        updated_at: new Date(NOW).toISOString(),
      },
    };
    await ci.fromWebhook(repo, payload);
    const started = db.repos.events
      .list({ type: WORKFLOW_RUN_EVENT, project_id: projectId })
      .flatMap((e) => triggers.onEvent(e));
    const checkouts = started.map((r) => stepCheckout({} as never, r.trigger, undefined));
    expect({ started: started.length, checkouts }).toEqual({ started: 0, checkouts: [] });
    expect(triggers.onEvent(finished({ trusted: undefined }))).toHaveLength(0);
    // A trusted completion still works and is not suppressed by an earlier rejected delivery.
    const dispatch = {
      ...payload,
      workflow_run: {
        ...payload.workflow_run,
        event: 'workflow_dispatch',
        head_repository: { full_name: 'Octo/VM' },
        head_branch: 'develop',
      },
    };
    expect(await ci.fromWebhook(repo, dispatch)).toBe(true);
    const [trusted] = db.repos.events.list({ type: WORKFLOW_RUN_EVENT, project_id: projectId });
    expect(triggers.onEvent(trusted!)).toHaveLength(1);
  });
  it('is a workflow with an optional branch and conclusion; a conclusion must be one the host reports', () => {
    expect(PipelineTrigger.parse({ type: 'ci', workflow: 'nightly.yml' })).toEqual({
      type: 'ci',
      workflow: 'nightly.yml',
    });
    expect(
      PipelineTrigger.safeParse({ type: 'ci', workflow: 'Nightly', branch: 'develop', conclusion: 'success' }).success,
    ).toBe(true);
    expect(PipelineTrigger.safeParse({ type: 'ci', workflow: 'Nightly', conclusion: 'green' }).success).toBe(false);
    expect(PipelineTrigger.safeParse({ type: 'ci' }).success).toBe(false);
  });

  it('matches by workflow name or file, branch and conclusion', () => {
    const t = (over: Record<string, unknown>) => ({ type: 'ci', workflow: 'nightly.yml', ...over }) as PipelineTrigger;
    const ctx = (over: Record<string, unknown> = {}) => contextOf(finished(over));
    expect(triggerMatches(t({}), ctx())).toBe(true);
    expect(triggerMatches(t({ workflow: 'Nightly' }), ctx())).toBe(true);
    expect(triggerMatches(t({ workflow: '.github/workflows/nightly.yml' }), ctx())).toBe(true);
    expect(triggerMatches(t({ workflow: 'images.yml' }), ctx())).toBe(false);
    expect(triggerMatches(t({ branch: 'develop' }), ctx())).toBe(true);
    expect(triggerMatches(t({ branch: 'main' }), ctx())).toBe(false);
    expect(triggerMatches(t({ conclusion: 'success' }), ctx())).toBe(true);
    expect(triggerMatches(t({ conclusion: 'success' }), ctx({ conclusion: 'failure' }))).toBe(false);
    expect(triggerMatches(t({ conclusion: 'failure' }), ctx({ conclusion: 'failure' }))).toBe(true);
    // A run recorded before VM-1710 has no file: only the name matches it.
    expect(triggerMatches(t({}), ctx({ workflow_file: undefined }))).toBe(false);
    expect(triggerMatches(t({}), { ...ctx(), type: 'repo.pushed' })).toBe(false);
  });

  it('starts nightly-promote once on a green Nightly of develop, with its branch and commit; red or other runs do not', () => {
    const p = promote();
    expect(triggers.onEvent(finished({ conclusion: 'failure', host_run_id: '41' }))).toHaveLength(0);
    expect(triggers.onEvent(finished({ branch: 'feature/x', host_run_id: '43' }))).toHaveLength(0);
    expect(
      triggers.onEvent(finished({ workflow: 'Images', workflow_file: 'images.yml', host_run_id: '44' })),
    ).toHaveLength(0);
    const green = finished();
    const [run] = triggers.onEvent(green);
    expect(run?.trigger).toMatchObject({ type: 'ci', ref: 'refs/heads/develop', sha: SHA, event_seq: green.seq });
    expect(run?.trigger.data).toMatchObject({
      conclusion: 'success',
      url: 'https://github.com/octo/vm/actions/runs/42',
    });
    // The same event again (a redelivery) starts nothing.
    expect(triggers.onEvent(green)).toHaveLength(0);
    expect(db.repos.pipelineRuns.list(p.id)).toHaveLength(1);
  });

  it('is for project pipelines only', () => {
    expect(() =>
      pipelines.create(
        {
          yaml: `
name: global-ci
triggers: [{type: ci, workflow: nightly.yml}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
        },
        owner,
      ),
    ).toThrow(/a ci trigger needs a project pipeline/);
  });

  it('the dry-run against a recorded run says whether the ci trigger starts it', async () => {
    const p = promote();
    const bus = new EventBus({ repos: db.repos, now: () => NOW });
    const publish = (over: Record<string, unknown>) =>
      bus.publish({
        type: WORKFLOW_RUN_EVENT,
        actor: 'system',
        project_id: projectId,
        summary: 'workspace: Nightly',
        data: finished(over).data as never,
      }).seq;
    const green = await pipelines.test(p.id, { event: publish({}) }, 'vm', owner);
    expect(green.trigger).toMatchObject({ type: 'ci', matches: true });
    const red = await pipelines.test(
      p.id,
      { event: publish({ conclusion: 'failure', host_run_id: '9' }) },
      'vm',
      owner,
    );
    expect(red.trigger).toMatchObject({
      matches: false,
      detail: `no trigger of the pipeline matches ${WORKFLOW_RUN_EVENT}`,
    });
  });
});

describe('polling for ci triggers', () => {
  it('polls a project whose enabled pipeline has a ci trigger, since its last change (at most 6 h back)', async () => {
    let clock = NOW;
    const polls: { branch?: string | undefined; since?: string | undefined }[] = [];
    const hostRuns: WorkflowRunInfo[] = [
      {
        id: '42',
        event: 'schedule',
        name: 'Nightly',
        file: 'nightly.yml',
        branch: 'develop',
        sha: SHA,
        conclusion: 'success',
        url: 'https://github.com/octo/vm/actions/runs/42',
        completed_at: new Date(NOW + 60_000).toISOString(),
        failed_jobs: [],
      },
    ];
    hostRuns.push(
      { ...hostRuns[0]!, id: '43', event: 'pull_request' },
      { ...hostRuns[0]!, id: '44', event: 'push', fork: true },
    );
    const github = {
      name: 'github',
      async workflowRuns(_name: string, opts: { branch?: string; since?: string } = {}) {
        polls.push({ branch: opts.branch, since: opts.since });
        return hostRuns.filter((r) => r.completed_at >= (opts.since ?? ''));
      },
    } as unknown as GitProvider;
    const bus = new EventBus({ repos: db.repos, now: () => clock });
    const ci = new CiWorkflowRuns({
      repos: db.repos,
      events: bus,
      gitFor: { forProject: () => github },
      now: () => clock,
    });
    // Nothing waits: no poll.
    expect(await ci.poll()).toBe(0);
    expect(polls).toHaveLength(0);

    const p = promote();
    clock = NOW + 2 * 60_000;
    expect(await ci.poll()).toBe(1);
    expect(polls).toEqual([{ branch: 'develop', since: p.updated_at }]);
    // Recorded once; the pipelines' event consumer starts the run.
    expect(await ci.poll()).toBe(0);
    const [event] = db.repos.events.list({ type: WORKFLOW_RUN_EVENT, project_id: projectId });
    expect(triggers.onEvent(event!)).toHaveLength(1);

    // Long after the last change the poll looks back at most CI_TRIGGER_LOOKBACK_MS.
    clock = NOW + 24 * 3_600_000;
    polls.length = 0;
    await ci.poll();
    expect(polls[0]?.since).toBe(new Date(clock - CI_TRIGGER_LOOKBACK_MS).toISOString());

    // A disabled pipeline is not polled for.
    db.repos.pipelines.update(p.id, { enabled: false } as never);
    polls.length = 0;
    await ci.poll();
    expect(polls).toHaveLength(0);
  });
});
