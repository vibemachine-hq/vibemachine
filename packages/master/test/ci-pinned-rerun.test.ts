// VM-2893: a `ci:` follow-up pinned to a run whose recorded attempt failed, while GitHub is running it again: it waits
// for that attempt instead of answering with the old failure.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CiRunInfo, GitProvider, Project, Run } from '@vibem/shared';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { CI_POLL_MS, CiWorkflowRuns } from '../src/git/ci-workflow-runs.js';
import { ChatFollowUps } from '../src/runs/chat-follow-ups.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

const T0 = Date.parse('2026-12-09T02:00:00.000Z');
let db: MasterDatabase;
let clock: number;
let host: CiRunInfo | null | Error;
let reads: number;
let delivered: string[];
let ci: CiWorkflowRuns;
let svc: ChatRequests;
let session: Run;

const run41 = (attempt: number, status: string, conclusion: string | null): CiRunInfo => ({
  id: '41',
  workflow: 'Nightly',
  path: '.github/workflows/nightly.yml',
  title: 'Nightly',
  branch: 'develop',
  sha: 'a'.repeat(40),
  event: 'schedule',
  status,
  conclusion,
  url: 'https://github.com/octo/code/actions/runs/41',
  created_at: new Date(T0 - 3_600_000).toISOString(),
  started_at: null,
  updated_at: new Date(clock).toISOString(),
  duration_s: null,
  attempt,
  failed_jobs: [],
});

beforeEach(() => {
  db = memoryDb(T0);
  clock = T0;
  reads = 0;
  delivered = [];
  const project = db.repos.projects.create({ name: 'Shop', slug: 'shop' } as never) as Project;
  const repo = db.repos.repos.create({
    project_id: project.id,
    name: 'code',
    role: 'code',
    remote: 'https://github.com/octo/code.git',
    default_branch: 'develop',
    provider_access: true,
  });
  const now = () => clock;
  const git = {
    name: 'github',
    workflowRuns: async () => [],
    ciRun: async () => {
      reads++;
      if (host instanceof Error) throw host;
      return host;
    },
  } as unknown as GitProvider;
  ci = new CiWorkflowRuns({
    repos: db.repos,
    events: new EventBus({ repos: db.repos, now }),
    gitFor: { forProject: () => git },
    now,
  });
  svc = new ChatRequests({
    repos: db.repos,
    followUps: new ChatFollowUps({
      repos: db.repos,
      now,
      ciProblem: (id) => ci.problem(id),
      ciRerun: (repoId, runId) => ci.rerun(repoId, runId),
    }),
    now,
    deliver: async (run, _project, text) => {
      delivered.push(text);
      return run;
    },
  });
  session = db.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  // The first attempt failed and was recorded a minute before the follow-up is set.
  ci.record(
    repo,
    {
      id: '41',
      attempt: 1,
      event: 'schedule',
      name: 'Nightly',
      file: 'nightly.yml',
      branch: 'develop',
      sha: 'a'.repeat(40),
      conclusion: 'failure',
      url: '',
      completed_at: new Date(T0).toISOString(),
      failed_jobs: ['gate'],
    },
    'webhook',
  );
  clock += 60_000;
});
afterEach(() => db.close());

/** Sets the follow-up and lets its first check, started by create(), finish. */
async function follow() {
  svc.create(
    session.id,
    {
      kind: 'follow_up',
      spec: { when: { on: 'ci_finished', workflow: 'nightly.yml', ci_run: '41' }, instruction: 'Look.' },
    } as never,
    { kind: 'run', run: session.id, project: session.project_id! },
    `run:${session.id}`,
  );
  await settled();
}
const settled = () => new Promise((resolve) => setImmediate(resolve));
async function check(afterMs = CI_POLL_MS) {
  clock += afterMs;
  await svc.sweepFollowUps();
}

it.each(['queued', 'in_progress'])(
  'waits while the run is %s again, then fires with the new attempt',
  async (status) => {
    host = run41(2, status, null);
    await follow();
    await check(30_000);
    expect(delivered).toEqual([]);
    // One question per poll interval, not per sweep.
    expect(reads).toBe(1);
    await check();
    expect(delivered).toEqual([]);
    host = run41(2, 'completed', 'success');
    await check();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain('Nightly on develop finished: success on attempt 2');
  },
);

it('fires at once with the recorded attempt when the run is not run again, or is gone', async () => {
  host = run41(1, 'completed', 'failure');
  await follow();
  host = null;
  await follow();
  expect(delivered).toHaveLength(2);
  for (const text of delivered) expect(text).toContain('Nightly on develop finished: failure');
});

it('fires with a newer attempt that completed before it was recorded', async () => {
  host = run41(2, 'completed', 'success');
  await follow();
  expect(delivered.join()).toContain('finished: success on attempt 2');
});

it('a host that cannot be read delays the recorded attempt, but never ends the wait for a known rerun', async () => {
  host = new Error('502');
  await follow();
  await check();
  expect(delivered).toEqual([]);
  await check();
  expect(delivered.join()).toContain('finished: failure');

  delivered = [];
  host = run41(2, 'in_progress', null);
  await follow();
  host = new Error('502');
  for (let i = 0; i < 5; i++) await check();
  expect(delivered).toEqual([]);
});

it('at its expiry the session gets the recorded attempt and that the run is still being run again', async () => {
  host = run41(2, 'in_progress', null);
  await follow();
  await check(8 * 86_400_000);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain('finished: failure');
  expect(delivered[0]).toContain('it is still being run again');
});
