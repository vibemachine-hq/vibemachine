// VM-2222: a "request changes" review of a pull request VibeMachine opened is swallowed when the read of the pull request
// itself fails once: `ProviderSync.syncPull` stores the comments as seen (`notes`) before it calls `getPullRequest`; when
// that call fails (rate limit, 5xx, timeout) the next pass sees no new review, so the waiting task never goes back to
// ready. The same happens without any error line when the lookup of the reviewer's rights fails once
// (`issueAuthorLookup` answers "unknown"): the review is stored as seen and quoted as untrusted, and never asked again.
// Expected (SPEC §17.13): "A `REQUEST_CHANGES` review sends tasks waiting on the pull request back to `ready`".
import type { Repo, Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import type { GitProvider } from '../../../../packages/master/src/git/provider.js';
import { GitProviderError } from '../../../../packages/master/src/git/provider.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let events: EventBus;
let tasks: TaskService;
let fake: FakeGitProvider;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  fake = new FakeGitProvider();
  fake.capabilities.pullRequests = true;
  await fake.createRepo({ name: 'p-lib' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'lib',
    role: 'code',
    remote: 'http://git.fake/vibem/p-lib.git',
    integration: 'pull_request',
  }) satisfies Repo;
  tasks = new TaskService({ db: mdb, events });
});
afterEach(() => mdb.close());

/** A run whose work waits in an open pull request. */
async function openPull() {
  const created = mdb.repos.tasks.create({ project_id: projectId, title: 'Add a parser' } as never);
  const task = mdb.repos.tasks.update(created.id, { status: 'review' })!;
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
    branches: { lib: `vibem/run-${r.id}` },
    commits: [{ repo: 'lib', sha: 'c0', message: 'work' }],
  } as never) as Run;
  const merges = new MergeService({ repos: mdb.repos, git: fake, gitFor: { forProject: () => fake }, tasks, events });
  await merges.afterRun(run);
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('waiting');
  return { task, pr: fake.pulls.get('p-lib')![0]! };
}
const syncWith = (git: GitProvider) =>
  new ProviderSync({ repos: mdb.repos, gitFor: { forProject: () => git }, tasks, events });

it('a pull request read that fails once does not swallow the "request changes" review', async () => {
  const { task, pr } = await openPull();
  fake.setIssueAuthor('owner', { trust: 'collaborator', merged_prs: 3 });
  fake.addComment('p-lib', pr.number, { body: 'Tests missing', kind: 'review', state: 'REQUEST_CHANGES' });
  const sync = syncWith(fake);
  const read = fake.getPullRequest.bind(fake);
  fake.getPullRequest = () => Promise.reject(new GitProviderError('unavailable', 'GitHub error (502)', 502));
  expect((await sync.syncProject(projectId)).errors).toHaveLength(1);
  fake.getPullRequest = read;
  await sync.syncProject(projectId); // the next pass, five minutes later
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});

it("a lookup of the reviewer's rights that fails once does not swallow the review", async () => {
  const { task, pr } = await openPull();
  fake.setIssueAuthor('owner', { trust: 'collaborator', merged_prs: 3 });
  fake.addComment('p-lib', pr.number, { body: 'Tests missing', kind: 'review', state: 'REQUEST_CHANGES' });
  const sync = syncWith(fake);
  const lookup = fake.issueAuthor.bind(fake);
  fake.issueAuthor = () => Promise.reject(new GitProviderError('unavailable', 'GitHub error (502)', 502));
  await sync.syncProject(projectId);
  fake.issueAuthor = lookup;
  await sync.syncProject(projectId); // the next pass, five minutes later
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});

it('control: without the failed read the review sends the task back', async () => {
  const { task, pr } = await openPull();
  fake.setIssueAuthor('owner', { trust: 'collaborator', merged_prs: 3 });
  fake.addComment('p-lib', pr.number, { body: 'Tests missing', kind: 'review', state: 'REQUEST_CHANGES' });
  await syncWith(fake).syncProject(projectId);
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});
