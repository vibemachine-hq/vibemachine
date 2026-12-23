// `ci:<workflow>[@<branch>][#<project>]` follow-ups (task VM-1421): the parser, the request-time check (a project with
// a GitHub repo), and firing once on the next completed run from the webhook and from polling.
import type { ChatRequest, GitProvider, Project, Run, WorkflowRunInfo, WorkflowRunsQuery } from '@vibem/shared';
import { followUpConditionText, followUpWhenText, parseFollowUpWhen } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { CiWorkflowRuns } from '../src/git/ci-workflow-runs.js';
import { ChatFollowUps } from '../src/runs/chat-follow-ups.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;
let bare: Project;
let clock: number;
let delivered: string[];
let hostRuns: WorkflowRunInfo[];
let polls: { name: string; branch?: string | undefined; since?: string | undefined; run?: string }[];
let ci: CiWorkflowRuns;
let svc: ChatRequests;

/** A GitHub-like provider: completed runs from `hostRuns`, failed jobs per run. */
function github(): GitProvider {
  return {
    name: 'github',
    async workflowRuns(name: string, opts: WorkflowRunsQuery = {}) {
      if (opts.run) {
        polls.push({ name, run: opts.run });
        return hostRuns.filter((r) => r.id === opts.run);
      }
      polls.push({ name, branch: opts.branch, since: opts.since });
      return hostRuns.filter((r) => (!opts.branch || r.branch === opts.branch) && r.completed_at >= (opts.since ?? ''));
    },
    async failedJobs(_name: string, id: string) {
      return id === '9' ? ['gate', 'e2e (chromium)'] : [];
    },
  } as unknown as GitProvider;
}

beforeEach(() => {
  mdb = memoryDb(Date.parse('2026-12-09T02:00:00.000Z'));
  project = mdb.repos.projects.create({ name: 'Shop', slug: 'shop' } as never) as Project;
  bare = mdb.repos.projects.create({ name: 'Bare', slug: 'bare' } as never) as Project;
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'code',
    role: 'code',
    remote: 'https://github.com/octo/code.git',
    default_branch: 'develop',
    provider_access: true,
  });
  clock = Date.parse('2026-12-09T02:00:00.000Z');
  delivered = [];
  hostRuns = [];
  polls = [];
  const now = () => clock;
  const bus = new EventBus({ repos: mdb.repos, now });
  ci = new CiWorkflowRuns({ repos: mdb.repos, events: bus, gitFor: { forProject: () => github() } });
  svc = new ChatRequests({
    repos: mdb.repos,
    followUps: new ChatFollowUps({ repos: mdb.repos, now, ciProblem: (id) => ci.problem(id) }),
    now,
    deliver: async (run, _project, text) => {
      delivered.push(text);
      return run;
    },
  });
});
afterEach(() => mdb.close());

function session(projectId = project.id): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
}

function followUp(run: Run, when: unknown): ChatRequest {
  return svc.create(
    run.id,
    { kind: 'follow_up', spec: { when, instruction: 'Check the nightly.' } },
    { kind: 'run', run: run.id, project: run.project_id },
    `run:${run.id}`,
  );
}

const repo = () => mdb.repos.repos.getByName(project.id, 'code')!;
const at = (min: number) => new Date(Date.parse('2026-12-09T02:00:00.000Z') + min * 60_000).toISOString();
const completed = (id: string, over: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo => ({
  id,
  event: 'schedule',
  name: 'Nightly',
  branch: 'develop',
  sha: 'a'.repeat(40),
  conclusion: 'success',
  url: `https://github.com/octo/code/actions/runs/${id}`,
  completed_at: at(10),
  failed_jobs: [],
  ...over,
});
const webhook = (run: WorkflowRunInfo, action = 'completed') => ({
  action,
  workflow_run: {
    id: Number(run.id),
    event: run.event,
    name: run.name,
    conclusion: run.conclusion,
    head_branch: run.branch,
    head_sha: run.sha,
    html_url: run.url,
    updated_at: run.completed_at,
    ...(run.file ? { path: `.github/workflows/${run.file}` } : {}),
  },
});

describe('--when ci: (VM-1421)', () => {
  it('ignores untrusted completions even for a pinned run (VM-2016)', async () => {
    const req = followUp(session(), { on: 'ci_finished', workflow: 'Nightly', ci_run: '77' });
    const bad = completed('77', { event: 'pull_request' });
    expect(await ci.fromWebhook(repo(), webhook(bad))).toBe(false);
    hostRuns.push(bad);
    expect(await ci.poll()).toBe(0);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    expect(delivered).toHaveLength(0);
  });
  it('parses ci:<workflow>[@<branch>][#<project>] and says it in words', () => {
    const now = Date.parse('2026-12-09T02:00:00Z');
    expect(parseFollowUpWhen('ci:Nightly@develop', now)).toEqual({
      on: 'ci_finished',
      workflow: 'Nightly',
      branch: 'develop',
    });
    expect(parseFollowUpWhen('ci:Nightly', now)).toEqual({ on: 'ci_finished', workflow: 'Nightly' });
    expect(parseFollowUpWhen('ci:Release build@main#shop', now)).toEqual({
      on: 'ci_finished',
      workflow: 'Release build',
      branch: 'main',
      project: 'shop',
    });
    // VM-1710: a file name, and a pinned run after the last colon.
    expect(parseFollowUpWhen('ci:images.yml@main#vibe-machine:49022164072', now)).toEqual({
      on: 'ci_finished',
      workflow: 'images.yml',
      branch: 'main',
      project: 'vibe-machine',
      ci_run: '49022164072',
    });
    expect(parseFollowUpWhen('ci:Deploy: prod:7', now)).toEqual({
      on: 'ci_finished',
      workflow: 'Deploy: prod',
      ci_run: '7',
    });
    expect(followUpConditionText({ on: 'ci_finished', workflow: 'Nightly', ci_run: '7' })).toBe(
      'when CI workflow Nightly (run 7) finishes',
    );
    expect(() => parseFollowUpWhen('ci:', now)).toThrow('needs a workflow name');
    expect(() => parseFollowUpWhen('ci::7', now)).toThrow('needs a workflow name');
    expect(() => parseFollowUpWhen('ci:Nightly@', now)).toThrow('needs a branch');
    expect(() => parseFollowUpWhen('ci:Nightly#', now)).toThrow('needs a project');
    const w = { on: 'ci_finished' as const, workflow: 'Nightly', branch: 'develop' };
    expect(followUpWhenText(w)).toBe('CI workflow Nightly on develop finished');
    expect(followUpConditionText(w)).toBe('when CI workflow Nightly on develop finishes');
  });

  it('is accepted for a project with a GitHub repo and refused with a reason otherwise', () => {
    const ok = followUp(session(), { on: 'ci_finished', workflow: 'Nightly', branch: 'develop' });
    expect(ok.state).toBe('pending');
    expect(() => followUp(session(bare.id), { on: 'ci_finished', workflow: 'Nightly' })).toThrow(
      'cannot wait for Nightly in project bare: it has no repo on its git provider',
    );
    // Another project's CI: only the global controller may name it; it must name one.
    expect(() => followUp(session(bare.id), { on: 'ci_finished', workflow: 'Nightly', project: 'shop' })).toThrow(
      "project shop is not this session's project",
    );
    const internal = mdb.repos.projects.create({ name: 'Ctl', slug: 'ctl', internal: true } as never) as Project;
    expect(() => followUp(session(internal.id), { on: 'ci_finished', workflow: 'Nightly' })).toThrow(
      'name the project whose CI to watch',
    );
    const named = followUp(session(internal.id), { on: 'ci_finished', workflow: 'Nightly', project: 'shop' });
    expect((named.spec as { when: unknown }).when).toEqual({
      on: 'ci_finished',
      workflow: 'Nightly',
      project: 'shop',
      project_id: project.id,
    });
  });

  it('a provider that reports no workflow runs is refused', () => {
    const plain = new ChatRequests({
      repos: mdb.repos,
      followUps: new ChatFollowUps({
        repos: mdb.repos,
        now: () => clock,
        ciProblem: (id) =>
          new CiWorkflowRuns({
            repos: mdb.repos,
            gitFor: { forProject: () => ({ name: 'gitea' }) as GitProvider },
          }).problem(id),
      }),
      now: () => clock,
      deliver: async (run) => run,
    });
    const run = session();
    expect(() =>
      plain.create(
        run.id,
        { kind: 'follow_up', spec: { when: { on: 'ci_finished', workflow: 'Nightly' }, instruction: 'x' } },
        { kind: 'run', run: run.id, project: run.project_id },
        `run:${run.id}`,
      ),
    ).toThrow('does not report workflow runs');
  });

  it('fires once from the webhook on the next completed run of that workflow and branch, with the failed jobs', async () => {
    const req = followUp(session(), { on: 'ci_finished', workflow: 'nightly', branch: 'develop' });
    clock = Date.parse(at(5));
    // A run that completed before it was set, another workflow, another branch, an unfinished run: no.
    expect(await ci.fromWebhook(repo(), webhook(completed('1', { completed_at: at(-5) })))).toBe(true);
    await ci.fromWebhook(repo(), webhook(completed('2', { name: 'CI' })));
    await ci.fromWebhook(repo(), webhook(completed('3', { branch: 'main' })));
    expect(await ci.fromWebhook(repo(), webhook(completed('4'), 'in_progress'))).toBe(false);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    // The failed nightly: its failed jobs come from the host.
    await ci.fromWebhook(repo(), webhook(completed('9', { conclusion: 'failure' })));
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({
      state: 'answered',
      answer: {
        met: true,
        note:
          'Nightly on develop finished: failure (https://github.com/octo/code/actions/runs/9); ' +
          'failed jobs: gate, e2e (chromium)',
      },
    });
    expect(delivered).toHaveLength(1);
    // A later run: the answered follow-up fires no more.
    await ci.fromWebhook(repo(), webhook(completed('10', { completed_at: at(20) })));
    await svc.sweepFollowUps();
    expect(delivered).toHaveLength(1);
  });

  it('fires from polling without a webhook; a run seen twice is recorded once', async () => {
    const req = followUp(session(), { on: 'ci_finished', workflow: 'Nightly', branch: 'develop' });
    expect(await ci.poll()).toBe(0);
    expect(polls).toEqual([{ name: 'code', branch: 'develop', since: req.created_at }]);
    hostRuns.push(completed('5', { completed_at: at(12) }));
    expect(await ci.poll()).toBe(1);
    expect(await ci.poll()).toBe(0);
    // The webhook of the same run arrives late: not recorded again.
    expect(await ci.fromWebhook(repo(), webhook(completed('5', { completed_at: at(12) })))).toBe(false);
    expect(mdb.repos.events.list({ type: 'git.workflow_run', project_id: project.id })).toHaveLength(1);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { met: true, note: expect.stringContaining('Nightly on develop finished: success') },
    });
    // Nothing waits any more: no host calls.
    polls = [];
    await ci.poll();
    expect(polls).toEqual([]);
  });

  it('fires for a run queued when it was set, named by its file, once that run completes (VM-1710)', async () => {
    // `vibem ci run images.yml`, then the follow-up: the run is queued (GitHub created it a second earlier).
    const req = followUp(session(), { on: 'ci_finished', workflow: 'images.yml', branch: 'main' });
    expect(req.state).toBe('pending');
    // Another workflow's run (no file match) and the queued run still running: nothing yet.
    hostRuns.push(completed('20', { name: 'CI', file: 'ci.yml', branch: 'main', completed_at: at(3) }));
    expect(await ci.poll()).toBe(1);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    // The queued run completes, failed: it fires with its conclusion, URL and failed jobs.
    clock = Date.parse(at(6));
    hostRuns.push(
      completed('9', {
        name: 'Images',
        file: 'images.yml',
        branch: 'main',
        conclusion: 'failure',
        completed_at: at(6),
        failed_jobs: ['gate', 'e2e (chromium)'],
      }),
    );
    expect(await ci.poll()).toBe(1);
    expect(
      mdb.repos.events.list({ type: 'git.workflow_run', project_id: project.id }).map((e) => e.data),
    ).toContainEqual(expect.objectContaining({ host_run_id: '9', workflow: 'Images', workflow_file: 'images.yml' }));
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({
      state: 'answered',
      answer: {
        met: true,
        note:
          'Images on main finished: failure (https://github.com/octo/code/actions/runs/9); ' +
          'failed jobs: gate, e2e (chromium)',
      },
    });
    expect(delivered).toHaveLength(1);
  });

  it('matches the file from the webhook path too, and a full workflow path (VM-1710)', async () => {
    const req = followUp(session(), { on: 'ci_finished', workflow: '.github/workflows/Nightly.yml' });
    clock = Date.parse(at(5));
    await ci.fromWebhook(repo(), webhook(completed('31', { name: 'Nightly gate run', file: 'nightly.yml' })));
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
  });

  it('a pinned run fires only for that run, also when it completed before the follow-up (VM-1710)', async () => {
    // Run 41 completed (and was recorded) before the follow-up was set.
    await ci.fromWebhook(repo(), webhook(completed('41', { completed_at: at(-30) })));
    clock = Date.parse(at(1));
    const late = followUp(session(), { on: 'ci_finished', workflow: 'Nightly', ci_run: '41' });
    expect((late.spec as { when: unknown }).when).toEqual({ on: 'ci_finished', workflow: 'Nightly', ci_run: '41' });
    const req = followUp(session(), { on: 'ci_finished', workflow: 'Nightly', branch: 'develop', ci_run: '42' });
    // The poll reads a pinned one by its id (VM-2394).
    await ci.poll();
    expect(polls).toEqual([
      { name: 'code', run: '41' },
      { name: 'code', run: '42' },
    ]);
    clock = Date.parse(at(10));
    await ci.fromWebhook(repo(), webhook(completed('43', { completed_at: at(10) })));
    await svc.sweepFollowUps();
    expect(svc.get(late.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(svc.get(req.id, undefined).state).toBe('pending');
    hostRuns.push(completed('42', { completed_at: at(12) }));
    expect(await ci.poll()).toBe(1);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { met: true, note: expect.stringContaining('/actions/runs/42') },
    });
  });

  it('fires for a run first recorded without its workflow file once the host reports the file (VM-1791)', async () => {
    // Bug hunt VM-1721: a master before VM-1710 recorded the run without `workflow_file`; record() skipped the run on
    // every later poll (host_run_id seen), so a `ci:nightly.yml` follow-up waited until it expired.
    const req = followUp(session(), { on: 'ci_finished', workflow: 'nightly.yml', branch: 'develop' });
    clock = Date.parse(at(12));
    new EventBus({ repos: mdb.repos, now: () => clock }).publish({
      type: 'git.workflow_run',
      actor: 'system',
      project_id: project.id,
      summary: 'code: Nightly on develop finished: success',
      data: {
        repo_id: repo().id,
        repo: 'code',
        workflow: 'Nightly',
        branch: 'develop',
        sha: 'a'.repeat(40),
        conclusion: 'success',
        url: 'https://github.com/octo/code/actions/runs/49105275599',
        completed_at: at(10),
        failed_jobs: [],
        host_run_id: '49105275599',
        source: 'poll',
      },
    } as never);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    // The same run without a file again (an old host answer, a webhook without a path): still recorded once.
    hostRuns.push(completed('49105275599'));
    expect(await ci.poll()).toBe(0);
    // The upgraded master polls and the host reports the file: recorded again with it, then never more.
    clock = Date.parse(at(100));
    hostRuns[0] = completed('49105275599', { file: 'nightly.yml' });
    expect(await ci.poll()).toBe(1);
    expect(await ci.poll()).toBe(0);
    expect(await ci.fromWebhook(repo(), webhook(hostRuns[0]!))).toBe(false);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(delivered).toHaveLength(1);
  });
});
