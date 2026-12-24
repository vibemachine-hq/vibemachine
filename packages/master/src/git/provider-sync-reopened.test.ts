// A pull request closed and opened again on the git server (the usual way to re-run its checks) is followed again
// (VM-2317, found by VM-2222; SPEC §17.13): the tasks its close sent back to `ready` wait for it once more, and merging
// it completes them.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { FakeGitProvider } from './fake.js';
import { ProviderSync, REOPEN_WINDOW_MS } from './provider-sync.js';
import { MergeService } from '../runs/merge.js';
import { TaskService } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let sync: ProviderSync;
let projectId: string;
let taskId: string;
let tasks: TaskService;
let merges: MergeService;
let run: Run;
let later: number;

beforeEach(async () => {
  mdb = memoryDb(Date.now()); // the sync compares stored times with its clock
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  git.capabilities.pullRequests = true;
  await git.createRepo({ name: 'p-lib' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'lib',
    role: 'code',
    remote: 'http://git.fake/vibem/p-lib.git',
    integration: 'pull_request',
  });
  tasks = new TaskService({ db: mdb, events });
  const gitFor = { forProject: () => git };
  later = 0;
  sync = new ProviderSync({ repos: mdb.repos, gitFor, tasks, events, now: () => Date.now() + later });
  const created = mdb.repos.tasks.create({ project_id: projectId, title: 'Add a parser' } as never);
  taskId = mdb.repos.tasks.update(created.id, { status: 'review' })!.id;
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [taskId],
  } as never);
  run = mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    branches: { lib: `vibem/run-${r.id}` },
    commits: [{ repo: 'lib', sha: 'c0', message: 'work' }],
  } as never) as Run;
  merges = new MergeService({ repos: mdb.repos, git, gitFor, tasks, events });
  await merges.afterRun(run);
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('waiting');
});
afterEach(() => mdb.close());

const pull = () => git.pulls.get('p-lib')![0]!;
const task = () => mdb.repos.tasks.get(taskId)!;
const link = () => mdb.repos.gitLinks.list({ project_id: projectId })[0]!;
const SYSTEM = { kind: 'controller', actor: 'system' } as const;

async function set(state: 'open' | 'closed' | 'merged') {
  pull().state = state;
  if (state === 'merged') pull().mergeSha = 'abc123';
  const report = await sync.syncProject(projectId);
  expect(report.errors).toEqual([]);
  return report;
}

it('closed, reopened and merged: the task waits for it again and is done with the merge', async () => {
  await set('closed');
  expect(task().status).toBe('ready');
  await set('open');
  expect(link().state).toBe('open');
  // Nothing for a second run to take.
  expect(task()).toMatchObject({ status: 'waiting', waiting_on: pull().url });
  expect(mdb.repos.events.list({ type: 'git.pr_reopened' })).toHaveLength(1);
  expect(await set('merged')).toMatchObject({ merged: 1, tasks_done: 1, errors: [] });
  expect(link().state).toBe('merged');
  expect(task().status).toBe('done');
  expect(mdb.repos.events.list({ type: 'run.integrated' })).toHaveLength(1);
});

it('reopened and merged between two passes', async () => {
  await set('closed');
  expect(await set('merged')).toMatchObject({ merged: 1, tasks_done: 1 });
  expect(task().status).toBe('done');
});

it('closed a second time: back to ready again; while it stays closed nothing happens', async () => {
  await set('closed');
  await set('open');
  expect(await set('closed')).toMatchObject({ closed: 1, tasks_reopened: 1 });
  const before = link();
  expect(await set('closed')).toMatchObject({ pull_requests: 0, closed: 0, tasks_reopened: 0 });
  expect(link()).toEqual(before);
  expect(mdb.repos.events.list({ type: 'git.pr_closed' })).toHaveLength(2);
});

it('a task a run has taken stays with it', async () => {
  await set('closed');
  tasks.act(task(), 'start', SYSTEM);
  await set('open');
  expect(link().state).toBe('open');
  expect(task().status).toBe('in_progress');
});

it('a ready task a run holds but has not started stays ready', async () => {
  await set('closed');
  mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [taskId],
  } as never);
  await set('open');
  expect(task().status).toBe('ready');
});

it('requested changes still wait for a dev run after a close and a reopen', async () => {
  git.setIssueAuthor('owner', { trust: 'collaborator', merged_prs: 3 });
  const review = { author: 'owner', kind: 'review', state: 'REQUEST_CHANGES' } as const;
  git.addComment('p-lib', pull().number, { ...review, body: 'Tests missing' });
  await set('open');
  expect(task().status).toBe('ready');
  await set('closed');
  await set('open');
  expect(task().status).toBe('ready');
});

it('changes requested while it was closed count when it is open again', async () => {
  git.setIssueAuthor('owner', { trust: 'collaborator', merged_prs: 3 });
  await set('closed');
  git.addComment('p-lib', pull().number, { author: 'owner', kind: 'review', state: 'REQUEST_CHANGES', body: 'No' });
  expect(await set('open')).toMatchObject({ comments: 1, tasks_reopened: 1 });
  expect(task().status).toBe('ready');
  expect(task().handoff).toContain('(request changes): No');
});

it('a pull request closed long ago is not asked for any more', async () => {
  await set('closed');
  later = REOPEN_WINDOW_MS + 60_000;
  git.calls.length = 0;
  await sync.syncProject(projectId);
  expect(git.calls).toEqual([]);
});

it('a run that takes up the pull request by its number opens the link again', async () => {
  await set('closed');
  pull().state = 'open';
  mdb.repos.tasks.update(taskId, { status: 'review' });
  await merges.afterRun(run);
  expect(link().state).toBe('open');
  expect(task().status).toBe('waiting');
});

it('control: merged without the detour completes it', async () => {
  const pr = git.pulls.get('p-lib')![0]!;
  pr.state = 'merged';
  pr.mergeSha = 'abc123';
  await sync.syncProject(projectId);
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('done');
});
