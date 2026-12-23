// VM-2222: a pull request closed and reopened on the git server (the usual way to re-run its checks) is never looked at
// again: the sync lists only links in state `open`, and closing set the link to `closed`. Merging it later completes
// nothing: the tasks went back to ready on the close, so a second run redoes work that is already merged.
// Expected (SPEC §17.13): "merged → the tasks are `done` (`git.pr_merged`, merge sha)"; a reopened issue is followed
// again (`issue_reopened`), a reopened pull request must be too.
import type { Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let sync: ProviderSync;
let projectId: string;
let taskId: string;

beforeEach(async () => {
  mdb = memoryDb();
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
  const tasks = new TaskService({ db: mdb, events });
  const gitFor = { forProject: () => git };
  sync = new ProviderSync({ repos: mdb.repos, gitFor, tasks, events });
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
  const run = mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    branches: { lib: `vibem/run-${r.id}` },
    commits: [{ repo: 'lib', sha: 'c0', message: 'work' }],
  } as never) as Run;
  await new MergeService({ repos: mdb.repos, git, gitFor, tasks, events }).afterRun(run);
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('waiting');
});
afterEach(() => mdb.close());

it('a pull request closed, reopened and merged completes its task', async () => {
  const pr = git.pulls.get('p-lib')![0]!;
  pr.state = 'closed';
  await sync.syncProject(projectId);
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('ready');
  pr.state = 'open'; // "Reopen pull request"
  await sync.syncProject(projectId);
  pr.state = 'merged';
  pr.mergeSha = 'abc123';
  await sync.syncProject(projectId);
  expect(mdb.repos.gitLinks.list({ project_id: projectId })[0]?.state).toBe('merged');
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('done');
});

it('control: merged without the detour completes it', async () => {
  const pr = git.pulls.get('p-lib')![0]!;
  pr.state = 'merged';
  pr.mergeSha = 'abc123';
  await sync.syncProject(projectId);
  expect(mdb.repos.tasks.get(taskId)?.status).toBe('done');
});
