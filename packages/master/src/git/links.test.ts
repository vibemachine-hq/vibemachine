// A repo pointed at another repository of its git server (VM-2312): the pull request and issue links of the old one are
// matched by number, and every repository counts from 1. They go with the old repository, unless it is the same one
// under a new name.
import type { Run, TrackerSource } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { FakeGitProvider } from './fake.js';
import { followSameOrigin } from './fetch.js';
import { linkRepoName, sameRepository } from './links.js';
import { GitProviderError } from './provider.js';
import { ProviderSync } from './provider-sync.js';
import { RepoService } from '../projects/repos.js';
import { MergeService } from '../runs/merge.js';
import { TaskService } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let sync: ProviderSync;
let merges: MergeService;
let repos: RepoService;
let projectId: string;
let events: EventBus;
let tasks: TaskService;

beforeEach(async () => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
  tasks = new TaskService({ db: mdb, events });
  const gitFor = { forProject: () => git };
  sync = new ProviderSync({ repos: mdb.repos, gitFor, tasks, events });
  merges = new MergeService({ repos: mdb.repos, git, gitFor, tasks, events });
  repos = new RepoService({ db: mdb, git, events, tasks });
});
afterEach(() => mdb.close());

/** The owner points the repo at the new repository. */
async function move() {
  const project = mdb.repos.projects.get(projectId)!;
  const repo = repos.load(project, 'shop');
  const moved = await repos.update(project, repo, { remote: 'http://git.fake/vibem/new-shop.git' } as never, 'owner');
  expect(moved.provider_access).toBe(true);
  return moved;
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

/** The same change by an older version: the remote moved, the links stayed. */
const moveKeepingLinks = () =>
  mdb.repos.repos.update(mdb.repos.repos.list(projectId)[0]!.id, { remote: 'http://git.fake/vibem/new-shop.git' });
const links = () => mdb.repos.gitLinks.list({ project_id: projectId });

it('the answer names the removed links and the tasks that go back to ready', async () => {
  const id = await runWithPull('Add a parser');
  const moved = await move();
  expect(links()).toEqual([]);
  expect(task(id)).toMatchObject({ status: 'ready', waiting_on: null });
  const warning = moved.warnings?.find((w) => w.code === 'links_dropped');
  expect(warning?.message).toContain('1 pull request and issue link of the old repository was removed');
  expect(warning?.message).toContain(task(id).key);
});

it('a renamed repository and another spelling of the remote keep the links', async () => {
  const id = await runWithPull('Add a parser');
  const project = mdb.repos.projects.get(projectId)!;
  const set = (remote: string) => repos.update(project, repos.load(project, 'shop'), { remote } as never, 'owner');
  expect((await set('http://git.fake/vibem/old-shop')).warnings).toBeUndefined();
  git.renamed.set('old-shop', 'new-shop');
  git.pulls.set('new-shop', git.pulls.get('old-shop')!);
  expect((await move()).warnings).toBeUndefined();
  expect(task(id).status).toBe('waiting');
  Object.assign(git.pulls.get('new-shop')![0]!, { state: 'merged', mergeSha: 'aaa' });
  await sync.syncProject(projectId);
  expect(task(id).status).toBe('done');
});

it('a provider that cannot answer refuses the change and leaves everything as it was', async () => {
  const id = await runWithPull('Add a parser');
  git.resolveRepo = () => Promise.reject(new GitProviderError('unavailable', 'down'));
  await expect(move()).rejects.toMatchObject({ statusCode: 503 });
  expect(mdb.repos.repos.list(projectId)[0]!.remote).toContain('old-shop');
  expect(links()).toHaveLength(1);
  expect(task(id).status).toBe('waiting');
});

it("issue links of the project's tracker stay with an unchanged scope", async () => {
  const repo = mdb.repos.repos.list(projectId)[0]!;
  const issue = { project_id: projectId, repo_id: repo.id, kind: 'issue', number: 7, title: 't' } as const;
  mdb.repos.gitLinks.create({ ...issue, url: 'https://tracker.example.com/browse/S-7' });
  await runWithPull('Add a parser');
  const tracker = { scope: () => ({ scope: 'S', mapped: true, unconfirmed: false }) } as unknown as TrackerSource;
  repos = new RepoService({ db: mdb, git, events, tasks, trackerFor: () => Promise.resolve(tracker) });
  await move();
  expect(links().map((l) => l.kind)).toEqual(['issue']);
});

it('the open intake card of a dropped issue link is resolved', async () => {
  const repo = mdb.repos.repos.list(projectId)[0]!;
  const link = mdb.repos.gitLinks.create({
    project_id: projectId,
    repo_id: repo.id,
    kind: 'issue',
    number: 3,
    url: 'https://git.example.com/vibem/old-shop/issues/3',
    title: 't',
    intake: 'pending',
  });
  const card = mdb.repos.inbox.create({
    project_id: projectId,
    type: 'approval',
    title: 'Issue #3',
    context: 'c',
    created_by: 'issue-intake',
    dedup_key: `issue-intake:${link.id}`,
  } as never);
  await move();
  expect(mdb.repos.inbox.get(card.id)!.status).toBe('resolved');
});

it('links an older version kept are dropped by the next pass, not looked up', async () => {
  const id = await runWithPull('Add a parser');
  const pr = git.pulls.get('old-shop')![0]!;
  git.pulls.set('new-shop', [{ ...pr, state: 'merged', url: 'https://git.example.com/vibem/new-shop/pulls/1' }]);
  moveKeepingLinks();
  const report = await sync.syncProject(projectId);
  expect(report).toMatchObject({ merged: 0, tasks_reopened: 1, errors: [] });
  expect(links()).toEqual([]);
  expect(task(id).status).toBe('ready');
});

it('a new pull request neither takes over nor supersedes a link an older version kept', async () => {
  const id = await runWithPull('Add a parser');
  moveKeepingLinks();
  const foreign = git.pulls.get('old-shop')![0]!;
  git.pulls.set('new-shop', [{ ...foreign, url: 'https://git.example.com/vibem/new-shop/pulls/1' }]);
  git.posted.length = 0;
  mdb.repos.tasks.update(id, { status: 'review', waiting_on: null });
  const run = mdb.repos.runs.list({ project_id: projectId })[0]!;
  const next = mdb.repos.runs.create({ ...run, id: undefined, task_ids: [id] } as never);
  await merges.afterRun(
    mdb.repos.runs.update(next.id, {
      status: 'succeeded',
      branches: { shop: `vibem/run-${next.id}` },
      commits: [{ repo: 'shop', sha: 'c1', message: 'rework' }],
    } as never) as Run,
  );
  expect(git.posted).toEqual([]);
  expect(links().map((l) => l.url)).toEqual([git.pulls.get('new-shop')!.at(-1)!.url]);
  expect(task(id).status).toBe('waiting');
});

it('sameRepository: another owner, server or a reused name is another repository', async () => {
  const to = 'http://git.fake/vibem/new-shop.git';
  expect(await sameRepository(git, 'http://git.fake/vibem/old-shop.git', to)).toBe(false);
  expect(await sameRepository(git, 'http://git.fake/other/new-shop.git', to)).toBe(false);
  expect(await sameRepository(git, 'http://elsewhere.example.com/vibem/new-shop.git', to)).toBe(false);
  expect(await sameRepository(git, 'gitea:o/x', 'gitea:o/x')).toBe(true);
  expect(await sameRepository(git, 'ssh://git@git.fake:2222/vibem/new-shop.git', to)).toBe(true);
});

it('linkRepoName reads the web URLs of every provider, and nothing else', () => {
  for (const path of [
    'o/shop/issues/1',
    'o/shop/pull/1',
    'o/shop/pulls/1',
    'o/shop/pull-requests/1',
    'g/sub/Shop/-/merge_requests/1',
    'g/shop/-/work_items/1',
  ]) {
    expect(linkRepoName(`https://git.example.com/${path}`), path).toBe('shop');
  }
  expect(linkRepoName('https://tracker.example.com/browse/S-7')).toBeNull();
  expect(linkRepoName('')).toBeNull();
});

it('a renamed repo is found through a redirect within the API origin only', async () => {
  const at = async (location: string) => {
    const seen: string[] = [];
    const get = followSameOrigin((url) => {
      seen.push(url);
      return Promise.resolve(
        seen.length === 1 ? new Response(null, { status: 301, headers: { location } }) : new Response('{}'),
      );
    });
    const status = await get('https://api.example.com/repos/o/old', {}).then(
      (r) => r.status,
      (e: Error) => e.message,
    );
    return { status, seen: seen.slice(1) };
  };
  expect(await at('/repositories/5')).toEqual({ status: 200, seen: ['https://api.example.com/repositories/5'] });
  expect(await at('https://evil.example.com/x')).toEqual({ status: 'redirect to another origin refused', seen: [] });
});
