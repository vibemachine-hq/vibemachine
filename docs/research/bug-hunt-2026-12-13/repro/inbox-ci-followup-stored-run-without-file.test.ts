// VM-1721 lead: chat follow-up 01M9QKD3S9SD10DZYYE1ZS3VYJ (`--when ci:nightly.yml@develop#vibe-machine`, set
// 2026-12-13 11:42:56Z) never fired for Nightly run 49105275599 (success, completed 11:52:02Z). The master recorded the
// run at 11:54:13Z as event git.workflow_run #59808 with `workflow: "Nightly"` and NO `workflow_file` (it ran a build
// from before VM-1710, which added the file). After the upgrade the follow-up still never matches: the stored event
// has no file, and `CiWorkflowRuns.record()` skips the run on every later poll because its host_run_id is already
// recorded — so the file never reaches the event log and the follow-up waits until it expires (7 days).
// This test asserts the correct behaviour (the follow-up fires once the host reports the run with its file) and
// FAILS while the bug is there.
import type { ChatRequest, GitProvider, Project, Run, WorkflowRunInfo } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { CiWorkflowRuns } from '../../../../packages/master/src/git/ci-workflow-runs.js';
import { ChatFollowUps } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const T0 = Date.parse('2026-12-13T11:42:00.000Z');
let mdb: MasterDatabase;
let project: Project;
let clock: number;
let hostRuns: WorkflowRunInfo[];
let ci: CiWorkflowRuns;
let svc: ChatRequests;
let bus: EventBus;

beforeEach(() => {
  mdb = memoryDb(T0);
  project = mdb.repos.projects.create({ name: 'Shop', slug: 'shop' } as never) as Project;
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'code',
    role: 'code',
    remote: 'https://github.com/octo/code.git',
    default_branch: 'develop',
    provider_access: true,
  });
  clock = T0;
  hostRuns = [];
  const now = () => clock;
  bus = new EventBus({ repos: mdb.repos, now });
  const github = {
    name: 'github',
    async workflowRuns(_n: string, opts: { branch?: string; since?: string } = {}) {
      return hostRuns.filter((r) => !opts.branch || r.branch === opts.branch);
    },
    async failedJobs() {
      return [];
    },
  } as unknown as GitProvider;
  ci = new CiWorkflowRuns({ repos: mdb.repos, events: bus, gitFor: { forProject: () => github } });
  svc = new ChatRequests({
    repos: mdb.repos,
    followUps: new ChatFollowUps({ repos: mdb.repos, now, ciProblem: (id) => ci.problem(id) }),
    now,
    deliver: async (run) => run,
  });
});
afterEach(() => mdb.close());

it('a ci:<file> follow-up fires for a run first recorded without its workflow file (before VM-1710)', async () => {
  const session = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  const req: ChatRequest = svc.create(
    session.id,
    { kind: 'follow_up', spec: { when: { on: 'ci_finished', workflow: 'nightly.yml', branch: 'develop' }, instruction: 'x' } },
    { kind: 'run', run: session.id, project: session.project_id },
    `run:${session.id}`,
  );
  // An older master build recorded the completed run without `workflow_file` (as event #59808 on the live master).
  clock = T0 + 12 * 60_000;
  bus.publish({
    type: 'git.workflow_run',
    actor: 'system',
    project_id: project.id,
    summary: 'code: Nightly on develop finished: success',
    data: {
      repo_id: mdb.repos.repos.getByName(project.id, 'code')!.id,
      repo: 'code',
      workflow: 'Nightly',
      branch: 'develop',
      sha: 'f'.repeat(40),
      conclusion: 'success',
      url: 'https://github.com/octo/code/actions/runs/49105275599',
      completed_at: new Date(T0 + 10 * 60_000).toISOString(),
      failed_jobs: [],
      host_run_id: '49105275599',
      source: 'poll',
    } as never,
  });
  // The upgraded master polls: the host now reports the same run with its file.
  clock = T0 + 100 * 60_000;
  hostRuns.push({
    id: '49105275599',
    name: 'Nightly',
    file: 'nightly.yml',
    branch: 'develop',
    sha: 'f'.repeat(40),
    conclusion: 'success',
    url: 'https://github.com/octo/code/actions/runs/49105275599',
    completed_at: new Date(T0 + 10 * 60_000).toISOString(),
    failed_jobs: [],
  });
  await ci.poll();
  await svc.sweepFollowUps();
  expect(svc.get(req.id, undefined).state).toBe('answered');
});
