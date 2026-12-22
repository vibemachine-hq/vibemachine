// VM-2222: a review of a pull request VibeMachine opened is never read when another review with a higher id was read
// before it: `seen.review` is the highest id read, but GitHub gives a review its id when its draft is started, so a
// review started before and submitted after another one has a lower id. The same mark loses a review for good when GitHub's
// rate limit refuses the lookup of the reviewer's rights in the pass that reads it: the 403 counts as "no collaborator".
// Expected (SPEC §17.13): "new conversation comments, reviews and inline review comments of open pull requests are
// appended to the tasks' handoffs"; "A `REQUEST_CHANGES` review sends tasks waiting on the pull request back to `ready`".
import type { Repo, Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { GitHubProvider } from '../../../../packages/master/src/git/github.js';
import type { GitProvider } from '../../../../packages/master/src/git/provider.js';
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

/** GitHub's answers for the pull request; `reviews` as its API lists them; `limit.used`: the rights lookup is refused. */
function github(
  number: number,
  reviews: { id: number; login: string; state: string; body: string }[],
  limit = { used: false },
) {
  return new GitHubProvider({
    owner: 'vibem',
    token: () => Promise.resolve('fake-token'), // secret-scan: allow (fake)
    fetch: (url: string) => {
      const path = new URL(url).pathname;
      const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      if (path === '/users/vibem') return json({ login: 'vibem', type: 'Organization' });
      if (path.endsWith(`/pulls/${number}/reviews`)) {
        return json(
          reviews.map((r) => ({
            id: r.id,
            user: { login: r.login },
            state: r.state,
            body: r.body,
            submitted_at: '2026-12-20T10:00:00Z',
          })),
        );
      }
      if (path.endsWith(`/pulls/${number}`)) {
        return json({ number, html_url: `https://github.com/vibem/p-lib/pull/${number}`, title: 't', state: 'open' });
      }
      if (/\/collaborators\//.test(path)) {
        // GitHub's documented answer when the rate limit is used up: 403 (or 429) with `x-ratelimit-remaining: 0`.
        const refused = JSON.stringify({ message: 'API rate limit exceeded' });
        return Promise.resolve(
          limit.used
            ? new Response(refused, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
            : new Response(null, { status: 204 }),
        );
      }
      if (path === '/search/issues') return json({ total_count: 0 });
      return json([]);
    },
  });
}

it('a review drafted before and submitted after another review is read', async () => {
  const { task, pr } = await openPull();
  // Dana starts a review (GitHub creates it: id 100, PENDING) and is still writing; a colleague's review comes in.
  const reviews = [
    { id: 100, login: 'dana', state: 'PENDING', body: '' },
    { id: 101, login: 'kim', state: 'COMMENTED', body: 'Looks fine to me.' },
  ];
  const sync = syncWith(github(pr.number, reviews));
  expect((await sync.syncProject(projectId)).errors).toEqual([]);
  expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('Looks fine to me.');
  // Dana submits: the same review id, now CHANGES_REQUESTED.
  reviews[0] = { id: 100, login: 'dana', state: 'CHANGES_REQUESTED', body: 'The empty input crashes.' };
  expect((await sync.syncProject(projectId)).errors).toEqual([]);
  expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('The empty input crashes.');
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});

it("a review is not lost when the rate limit refuses the lookup of the reviewer's rights once", async () => {
  const { task, pr } = await openPull();
  const limit = { used: true };
  const reviews = [{ id: 100, login: 'dana', state: 'CHANGES_REQUESTED', body: 'The empty input crashes.' }];
  const sync = syncWith(github(pr.number, reviews, limit));
  await sync.syncProject(projectId);
  limit.used = false;
  await sync.syncProject(projectId); // the next pass, after the reset
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});

it('control: reviews submitted in the order of their ids send the task back', async () => {
  const { task, pr } = await openPull();
  const reviews = [{ id: 100, login: 'kim', state: 'COMMENTED', body: 'Looks fine to me.' }];
  const sync = syncWith(github(pr.number, reviews));
  await sync.syncProject(projectId);
  reviews.push({ id: 101, login: 'dana', state: 'CHANGES_REQUESTED', body: 'The empty input crashes.' });
  await sync.syncProject(projectId);
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
});
