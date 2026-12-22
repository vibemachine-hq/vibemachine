// VM-2222: the same defect as hook-pr-review-lower-id.test.ts on Gitea. Gitea stores a review and its inline comments when
// they are drafted and keeps their ids on submit (models/issues/review.go, SubmitReview updates the pending row), so a
// review submitted after somebody else's review or comment has lower ids than the highest one the sync has read
// (`seen.review`, `seen.comment`): it never reaches the task, and "Request changes" does not send the task back.
// Expected (SPEC §17.13): "new conversation comments, reviews and inline review comments of open pull requests are
// appended to the tasks' handoffs"; "A `REQUEST_CHANGES` review sends tasks waiting on the pull request back to `ready`".
import type { Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { GiteaProvider } from '../../../../packages/master/src/git/gitea.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

interface Inline {
  id: number;
  body: string;
}
interface Review {
  id: number;
  login: string;
  state: 'PENDING' | 'COMMENT' | 'REQUEST_CHANGES';
  body: string;
  inline?: Inline[];
}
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
  });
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
  await new MergeService({ repos: mdb.repos, git: fake, gitFor: { forProject: () => fake }, tasks, events }).afterRun(
    run,
  );
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('waiting');
  return { task, pr: fake.pulls.get('p-lib')![0]! };
}

/** Gitea's answers for the pull request (an admin sees pending reviews too); lists as they are now. */
function sync(number: number, reviews: Review[], comments: { id: number; login: string; body: string }[] = []) {
  const at = '2026-12-20T10:00:00Z';
  const git = new GiteaProvider({
    url: 'https://gitea.example.com',
    token: () => 'fake-admin-token', // secret-scan: allow (fake)
    owner: 'vibem',
    fetch: async (url: string) => {
      const path = new URL(url).pathname.replace('/api/v1', '');
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      const repo = '/repos/vibem/p-lib';
      if (/^\/(users|orgs)\/vibem$/.test(path)) return json({ id: 1, login: 'vibem', username: 'vibem' });
      if (path === `${repo}/issues/${number}/comments`)
        return json(comments.map((c) => ({ id: c.id, user: { login: c.login }, body: c.body, created_at: at })));
      if (path === `${repo}/pulls/${number}/reviews`)
        return json(
          reviews.map((r) => ({
            id: r.id,
            user: { login: r.login },
            state: r.state,
            body: r.body,
            comments_count: r.inline?.length ?? 0,
            submitted_at: at,
          })),
        );
      const inline = new RegExp(`^${repo}/pulls/${number}/reviews/(\\d+)/comments$`).exec(path);
      if (inline) {
        const r = reviews.find((x) => x.id === Number(inline[1]))!;
        return json(
          (r.inline ?? []).map((c) => ({
            id: c.id,
            user: { login: r.login },
            body: c.body,
            path: 'a.ts',
            created_at: at,
          })),
        );
      }
      if (path === `${repo}/pulls/${number}`)
        return json({
          number,
          html_url: `https://gitea.example.com/vibem/p-lib/pulls/${number}`,
          title: 't',
          state: 'open',
        });
      if (path.includes('/collaborators/')) return new Response(null, { status: 204 });
      return json([]);
    },
  });
  return new ProviderSync({ repos: mdb.repos, gitFor: { forProject: () => git }, tasks, events });
}
const state = (id: string) => mdb.repos.tasks.get(id)!;

it('a review drafted before and submitted after another review sends the task back', async () => {
  const { task, pr } = await openPull();
  const reviews: Review[] = [
    { id: 100, login: 'dana', state: 'PENDING', body: '' },
    { id: 101, login: 'kim', state: 'COMMENT', body: 'Looks fine to me.' },
  ];
  const s = sync(pr.number, reviews);
  expect((await s.syncProject(projectId)).errors).toEqual([]);
  expect(state(task.id).handoff).toContain('Looks fine to me.');
  reviews[0] = { id: 100, login: 'dana', state: 'REQUEST_CHANGES', body: 'The empty input crashes.' };
  expect((await s.syncProject(projectId)).errors).toEqual([]);
  expect({
    status: state(task.id).status,
    told: state(task.id).handoff?.includes('The empty input crashes.'),
  }).toEqual({ status: 'ready', told: true });
});

it('a review with inline comments only, drafted before and submitted after a comment, sends the task back', async () => {
  const { task, pr } = await openPull();
  // Dana drafts an inline comment (comment 500 of a pending review); then kim comments in the conversation (501).
  const reviews: Review[] = [
    { id: 100, login: 'dana', state: 'PENDING', body: '', inline: [{ id: 500, body: 'crash' }] },
  ];
  const comments = [{ id: 501, login: 'kim', body: 'Looks fine to me.' }];
  const s = sync(pr.number, reviews, comments);
  expect((await s.syncProject(projectId)).errors).toEqual([]);
  expect(state(task.id).handoff).toContain('Looks fine to me.');
  reviews[0] = { ...reviews[0]!, state: 'REQUEST_CHANGES' };
  expect((await s.syncProject(projectId)).errors).toEqual([]);
  expect({ status: state(task.id).status, told: state(task.id).handoff?.includes('crash') }).toEqual({
    status: 'ready',
    told: true,
  });
});

it('control: the same review sends the task back when nobody else wrote in between', async () => {
  const { task, pr } = await openPull();
  const reviews: Review[] = [
    { id: 100, login: 'dana', state: 'PENDING', body: '', inline: [{ id: 500, body: 'crash' }] },
  ];
  const s = sync(pr.number, reviews);
  await s.syncProject(projectId);
  reviews[0] = { ...reviews[0]!, state: 'REQUEST_CHANGES' };
  expect((await s.syncProject(projectId)).errors).toEqual([]);
  expect({ status: state(task.id).status, told: state(task.id).handoff?.includes('crash') }).toEqual({
    status: 'ready',
    told: true,
  });
});
