// VM-2222: when the owner points a repo at another repository of the same git server, the pull request and issue links of
// the old one stay (`RepoService.update` does not touch `git_links`). They are matched by number only, so
// (1) an unrelated pull request with the same number that is merged in the new repository finishes the waiting task;
// (2) a finished task comments on and closes an unrelated issue of the new repository;
// (3) an issue of the new repository whose number the old one had never becomes a task;
// (4) a pull request VibeMachine opens in the new repository under a number the old one had takes over the old link with
//     its state `merged`, so it is never followed and its task waits for good.
// Expected: a link names one pull request or issue (`url`). SPEC §17.16 says so for an import: links travel only for
// "repos that stay on the same remote"; DECISIONS (VM-1355) for a provider move: "their numbers name other objects on the
// new provider: the sync would reopen or close the wrong tasks".
import type { Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { RepoService } from '../../../../packages/master/src/projects/repos.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let sync: ProviderSync;
let merges: MergeService;
let repos: RepoService;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  git.capabilities.pullRequests = true;
  await git.createRepo({ name: 'old-shop' });
  await git.createRepo({ name: 'new-shop' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'shop',
    role: 'code',
    remote: 'http://git.fake/vibem/old-shop.git',
    integration: 'pull_request',
    issue_sync: true,
  });
  const tasks = new TaskService({ db: mdb, events });
  const gitFor = { forProject: () => git };
  sync = new ProviderSync({ repos: mdb.repos, gitFor, tasks, events });
  merges = new MergeService({ repos: mdb.repos, git, gitFor, tasks, events });
  repos = new RepoService({ db: mdb, git, events });
});
afterEach(() => mdb.close());

/** The owner points the repo at the new repository. */
async function move(): Promise<void> {
  const project = mdb.repos.projects.get(projectId)!;
  const repo = repos.load(project, 'shop');
  const moved = await repos.update(project, repo, { remote: 'http://git.fake/vibem/new-shop.git' } as never, 'owner');
  expect(moved.provider_access).toBe(true);
}
const task = (id: string) => mdb.repos.tasks.get(id)!;

/** A finished run with one commit; its task then waits for the pull request VibeMachine opens. */
async function runWithPull(title: string) {
  const created = mdb.repos.tasks.create({ project_id: projectId, title } as never);
  mdb.repos.tasks.update(created.id, { status: 'review' });
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [created.id],
  } as never);
  const run = mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    branches: { shop: `vibem/run-${r.id}` },
    commits: [{ repo: 'shop', sha: 'c0', message: 'work' }],
  } as never) as Run;
  await merges.afterRun(run);
  expect(task(created.id).status).toBe('waiting');
  return created.id;
}

it('a merged pull request of the new repository does not finish the task of an old one', async () => {
  const id = await runWithPull('Add a parser');
  const pr = git.pulls.get('old-shop')![0]!;
  await move();
  // Somebody else's pull request of the new repository has the same number and was merged long ago.
  git.pulls.set('new-shop', [
    {
      ...pr,
      url: 'https://git.example.com/vibem/new-shop/pulls/1',
      title: 'Fix a typo',
      head: 'typo',
      state: 'merged',
      mergeSha: 'fff',
    },
  ]);
  await sync.syncProject(projectId);
  expect(pr.state).toBe('open');
  expect(task(id).status).not.toBe('done');
});

it('a pull request opened in the new repository is followed although the old one had its number', async () => {
  const first = await runWithPull('Add a parser');
  Object.assign(git.pulls.get('old-shop')![0]!, { state: 'merged', mergeSha: 'aaa' });
  await sync.syncProject(projectId);
  expect(task(first).status).toBe('done'); // all work of the old repository is finished
  await move();
  Object.assign(git, { numbers: 0 }); // every repository counts from 1 (the fake has one counter for all)
  const second = await runWithPull('Add a printer');
  const pr = git.pulls.get('new-shop')![0]!;
  expect(pr.number).toBe(1);
  Object.assign(pr, { state: 'merged', mergeSha: 'bbb' });
  await sync.syncProject(projectId);
  expect(task(second).status).toBe('done');
});

it('control: a second pull request of the same repository is followed', async () => {
  await runWithPull('Add a parser');
  const second = await runWithPull('Add a printer');
  Object.assign(git.pulls.get('old-shop')![1]!, { state: 'merged', mergeSha: 'bbb' });
  await sync.syncProject(projectId);
  expect(task(second).status).toBe('done');
});

it('issues of the new repository are taken in, and finished work closes none of them', async () => {
  git.setIssueAuthor('alice', { trust: 'collaborator', merged_prs: 3 });
  const { number } = git.addIssue('old-shop', { title: 'Login is slow' });
  await sync.syncProject(projectId);
  const old = mdb.repos.tasks.list(projectId).find((t) => t.title.includes('Login is slow'))!;
  expect(old).toBeTruthy();
  await move();
  // Every repository counts its issues from 1.
  const other = git.addIssue('new-shop', { title: 'Data loss on import', number });
  mdb.repos.tasks.update(old.id, { status: 'done' });
  git.posted.length = 0;
  await sync.syncProject(projectId);
  await sync.syncProject(projectId);
  const titles = mdb.repos.tasks.list(projectId).map((t) => t.title);
  const state = git.issues.get('new-shop')!.find((i) => i.number === other.number)!.state;
  expect({ state, taken: titles.some((t) => t.includes('Data loss on import')) }).toEqual({
    state: 'open',
    taken: true,
  });
});

it('control: without the move the same issue number is the same issue', async () => {
  git.setIssueAuthor('alice', { trust: 'collaborator', merged_prs: 3 });
  git.addIssue('old-shop', { title: 'Login is slow' });
  await sync.syncProject(projectId);
  const old = mdb.repos.tasks.list(projectId).find((t) => t.title.includes('Login is slow'))!;
  mdb.repos.tasks.update(old.id, { status: 'done' });
  await sync.syncProject(projectId);
  expect(git.issues.get('old-shop')![0]!.state).toBe('closed');
});
