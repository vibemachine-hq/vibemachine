// Integration strategy `pull_request` and issue sync (SPEC §17.13, task VM-21): the post-run merge opens a pull
// request, the sync turns comments into task notes, a merged pull request completes the tasks, issues become tasks.
import type { Repo, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { MergeService } from '../runs/merge.js';
import { TaskService } from '../tasks/service.js';
import { FakeGitProvider } from './fake.js';
import { mapIssueLabels, ProviderSync } from './provider-sync.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let events: EventBus;
let tasks: TaskService;
let merges: MergeService;
let sync: ProviderSync;
let projectId: string;
let lib: Repo;

beforeEach(async () => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  git.capabilities.pullRequests = true;
  await git.createRepo({ name: 'p-workspace' });
  await git.createRepo({ name: 'p-lib' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  });
  lib = mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'lib',
    role: 'code',
    remote: 'http://git.fake/vibem/p-lib.git',
    integration: 'pull_request',
  });
  tasks = new TaskService({ db: mdb, events });
  const gitFor = { forProject: () => git };
  merges = new MergeService({ repos: mdb.repos, git, gitFor, tasks, events, uiUrl: () => 'https://vm.example.com/' });
  sync = new ProviderSync({ repos: mdb.repos, gitFor, tasks, events });
});
afterEach(() => mdb.close());

/** A dev run that finished its task (in review) with commits in the given repos. */
function finishedRun(repos: string[], title = 'Add a parser') {
  const created = mdb.repos.tasks.create({ project_id: projectId, title, acceptance: ['parses'] } as never);
  const task = mdb.repos.tasks.update(created.id, { status: 'review', handoff: 'Done. vitest: 12 passed.' })!;
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [task.id],
  } as never);
  const run = mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    branches: Object.fromEntries(repos.map((n) => [n, `vibem/run-${r.id}`])),
    commits: repos.map((repo, i) => ({ repo, sha: `c${i}`, message: 'work' })),
  } as never) as Run;
  return { run, task };
}

describe('integration pull_request (task VM-21)', () => {
  it('opens a pull request instead of merging; the task waits for it', async () => {
    const { run, task } = finishedRun(['workspace', 'lib']);
    const res = await merges.afterRun(run);
    expect(res.map((m) => [m.repo, m.result.status])).toEqual([
      ['workspace', 'merged'],
      ['lib', 'pr_opened'],
    ]);
    // Only the direct repo was merged.
    expect(git.merges.map((m) => m.repo)).toEqual(['p-workspace']);
    const pr = git.pulls.get('p-lib')![0]!;
    expect(pr).toMatchObject({ head: `vibem/run-${run.id}`, base: 'main', title: `${task.key}: Add a parser` });
    expect(pr.body).toContain(`https://vm.example.com/projects/p/runs/${run.id}`);
    expect(pr.body).toContain('vitest: 12 passed.');
    expect(pr.body).toContain('- parses');
    const links = mdb.repos.gitLinks.list({ project_id: projectId });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ kind: 'pull_request', number: pr.number, state: 'open', task_ids: [task.id] });
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'waiting', waiting_on: pr.url });
    expect(mdb.repos.events.list({ type: 'run.pr_opened' })[0]?.summary).toBe(
      `vibem/run-${run.id} (lib) pull request #${pr.number} opened into main: ${pr.url}`,
    );
  });

  it('comments become task notes; a merged pull request completes the task', async () => {
    const { run, task } = finishedRun(['lib']);
    await merges.afterRun(run);
    const pr = git.pulls.get('p-lib')![0]!;
    git.addComment('p-lib', pr.number, { body: 'Please rename `parse`', author: 'owner' });
    git.addComment('p-lib', pr.number, { body: 'nit', path: 'src/parse.ts', state: 'COMMENT' });
    git.addComment('p-lib', pr.number, { body: '<!-- vibemachine -->\nown comment' });
    let report = await sync.syncProject(projectId);
    expect(report).toMatchObject({ pull_requests: 1, comments: 2, merged: 0, errors: [] });
    const noted = mdb.repos.tasks.get(task.id)!;
    expect(noted.handoff).toContain(`## Review comments on pull request #${pr.number}`);
    expect(noted.handoff).toContain('- **owner**: Please rename `parse`');
    expect(noted.handoff).toContain('on `src/parse.ts`: nit');
    expect(noted.handoff).not.toContain('own comment');
    expect(noted.status).toBe('waiting');
    const notes = mdb.repos.events.list({ type: 'git.comment' });
    expect(notes).toHaveLength(2);
    expect(notes[0]?.task_id).toBe(task.id);
    // Seen comments are not noted twice.
    report = await sync.syncProject(projectId);
    expect(report.comments).toBe(0);

    pr.state = 'merged';
    pr.mergeSha = 'abc123';
    report = await sync.syncProject(projectId);
    expect(report).toMatchObject({ merged: 1, tasks_done: 1 });
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('done');
    expect(mdb.repos.gitLinks.list({ project_id: projectId })[0]?.state).toBe('merged');
    expect(mdb.repos.events.list({ type: 'git.pr_merged' })[0]?.data).toMatchObject({
      sha: 'abc123',
      number: pr.number,
    });
    expect(mdb.repos.events.list({ type: 'run.integrated' })[0]).toMatchObject({
      run_id: run.id,
      data: { mode: 'pull_request', repos: [{ repo: 'lib', base: 'main', status: 'merged', sha: 'abc123' }] },
    });
    // A merged link is not looked at again.
    git.calls.length = 0;
    await sync.syncProject(projectId);
    expect(git.calls).toEqual([]);
  });

  it('"request changes" and an unmerged close send the task back to ready', async () => {
    const { run, task } = finishedRun(['lib']);
    await merges.afterRun(run);
    const pr = git.pulls.get('p-lib')![0]!;
    git.addComment('p-lib', pr.number, { body: 'Tests missing', kind: 'review', state: 'REQUEST_CHANGES' });
    const report = await sync.syncProject(projectId);
    expect(report.tasks_reopened).toBe(1);
    const back = mdb.repos.tasks.get(task.id)!;
    expect(back.status).toBe('ready');
    expect(back.handoff).toContain('- **owner** (request changes): Tests missing');

    // The next run reworks the task: its pull request supersedes the old one.
    tasks.act(back, 'start', { kind: 'controller', actor: 'system' });
    mdb.repos.tasks.update(task.id, { status: 'review' });
    const r2 = mdb.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const run2 = mdb.repos.runs.update(r2.id, {
      status: 'succeeded',
      branches: { lib: `vibem/run-${r2.id}` },
      commits: [{ repo: 'lib', sha: 'd1', message: 'tests' }],
    } as never) as Run;
    await merges.afterRun(run2);
    const [first, second] = git.pulls.get('p-lib')!;
    expect(first?.state).toBe('closed');
    expect(git.posted[0]).toMatchObject({ number: first!.number, close: true });
    expect(git.posted[0]?.body).toContain(`Superseded by #${second!.number}`);
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'waiting', waiting_on: second!.url });

    second!.state = 'closed';
    const closed = await sync.syncProject(projectId);
    expect(closed).toMatchObject({ closed: 1, tasks_reopened: 1 });
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
    expect(mdb.repos.events.list({ type: 'git.pr_closed' })).toHaveLength(1);
  });

  it('a task with pull requests in two repos is done when both are merged', async () => {
    const ws = mdb.repos.repos.getByName(projectId, 'workspace')!;
    mdb.repos.repos.update(ws.id, { integration: 'pull_request' });
    const { run, task } = finishedRun(['workspace', 'lib']);
    await merges.afterRun(run);
    const wsPr = git.pulls.get('p-workspace')![0]!;
    const libPr = git.pulls.get('p-lib')![0]!;
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'waiting', waiting_on: wsPr.url });
    wsPr.state = 'merged';
    expect((await sync.syncProject(projectId)).tasks_done).toBe(0);
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'waiting', waiting_on: libPr.url });
    libPr.state = 'merged';
    expect((await sync.syncProject(projectId)).tasks_done).toBe(1);
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('done');
  });

  it('a provider failure while opening is a merge error, nothing linked', async () => {
    const { run, task } = finishedRun(['lib']);
    git.capabilities.pullRequests = true;
    await git.deleteRepo('p-lib');
    const [m] = await merges.afterRun(run);
    expect(m?.result.status).toBe('error');
    expect(mdb.repos.gitLinks.list({})).toEqual([]);
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('review');
    expect(mdb.repos.events.list({ type: 'run.merge_failed' })).toHaveLength(1);
  });
});

describe('issue sync (task VM-21)', () => {
  beforeEach(() => {
    lib = mdb.repos.repos.update(lib.id, { issue_sync: true })!;
  });

  it('a new issue becomes a task with mapped labels; comments are notes; done closes the issue', async () => {
    const issue = git.addIssue('p-lib', {
      title: 'Crash on empty input',
      body: 'Steps: run it',
      labels: ['bug', 'priority/high', 'ready', 'Parser'],
    });
    git.addIssue('p-lib', { title: 'Old', state: 'closed' });
    let report = await sync.syncProject(projectId);
    expect(report).toMatchObject({ issues: 2, tasks_created: 1, errors: [] });
    const [link] = mdb.repos.gitLinks.list({ kind: 'issue' });
    const task = mdb.repos.tasks.get(link!.task_ids[0]!)!;
    expect(task).toMatchObject({
      title: 'Crash on empty input',
      type: 'bug',
      priority: 1,
      status: 'ready',
      source: 'external:fake',
    });
    expect(task.labels).toEqual(['parser', 'issue']);
    expect(task.description).toContain(`From issue #${issue.number} in \`lib\` by alice: ${issue.url}`);
    expect(mdb.repos.events.list({ type: 'git.issue_synced' })[0]?.data).toMatchObject({ action: 'task_created' });
    // Not twice.
    report = await sync.syncProject(projectId);
    expect(report.tasks_created).toBe(0);

    git.addComment('p-lib', issue.number, { body: 'Also on Windows', author: 'bob' });
    await sync.syncProject(projectId);
    expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('- **bob**: Also on Windows');

    mdb.repos.tasks.update(task.id, { status: 'done', handoff: 'Fixed in parser.' });
    report = await sync.syncProject(projectId);
    expect(report.issues_closed).toBe(1);
    expect(git.posted.at(-1)).toMatchObject({ number: issue.number, close: true });
    expect(git.posted.at(-1)?.body).toContain(`${task.key} is done in VibeMachine:\n\nFixed in parser.`);
    expect(issue.state).toBe('closed');
    expect(mdb.repos.gitLinks.get(link!.id)?.state).toBe('closed');
  });

  it('closing the issue cancels an unstarted task; reopening reopens it', async () => {
    const issue = git.addIssue('p-lib', { title: 'Docs typo' });
    await sync.syncProject(projectId);
    const [link] = mdb.repos.gitLinks.list({ kind: 'issue' });
    const taskId = link!.task_ids[0]!;
    expect(mdb.repos.tasks.get(taskId)?.status).toBe('backlog');
    issue.state = 'closed';
    expect((await sync.syncProject(projectId)).tasks_cancelled).toBe(1);
    expect(mdb.repos.tasks.get(taskId)?.status).toBe('cancelled');
    issue.state = 'open';
    expect((await sync.syncProject(projectId)).tasks_reopened).toBe(1);
    expect(mdb.repos.tasks.get(taskId)?.status).toBe('ready');
  });

  it('does nothing without issue_sync or a provider with pull requests', async () => {
    git.addIssue('p-lib', { title: 'X' });
    mdb.repos.repos.update(lib.id, { issue_sync: false });
    expect((await sync.syncProject(projectId)).issues).toBe(0);
    mdb.repos.repos.update(lib.id, { issue_sync: true });
    git.capabilities.pullRequests = false;
    expect((await sync.syncProject(projectId)).issues).toBe(0);
  });
});

describe('mapIssueLabels', () => {
  it('maps priority, type and status labels and keeps the rest', () => {
    expect(mapIssueLabels(['P0', 'enhancement', 'UI'])).toEqual({
      priority: 0,
      type: 'feature',
      status: 'backlog',
      labels: ['ui'],
    });
    expect(mapIssueLabels(['priority/low', 'type/chore', 'status/ready'])).toMatchObject({
      priority: 3,
      type: 'chore',
      status: 'ready',
      labels: [],
    });
    expect(mapIssueLabels(['1', 'question'])).toMatchObject({ priority: 2, type: 'research', labels: ['1'] });
  });
});
