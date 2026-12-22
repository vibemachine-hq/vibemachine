// VM-2222: about every second later review verdict of a Bitbucket pull request is never read. Bitbucket gives verdicts no
// id, so `BitbucketProvider.listComments` derives one as a hash ("a new verdict is a new entry"), but the provider sync
// reads only ids above the highest it has seen (`seen.review`). Same root cause as hook-pr-review-lower-id.test.ts.
// Expected (SPEC §17.13): "new … reviews … of open pull requests are appended to the tasks' handoffs"; reviews of a
// provider without an author lookup "go into the handoff's review section quoted" (they reopen nothing: VM-1305).
import type { Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { BitbucketProvider } from '../../../../packages/master/src/git/bitbucket.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import type { GitProvider } from '../../../../packages/master/src/git/provider.js';
import { ProviderSync } from '../../../../packages/master/src/git/provider-sync.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

interface Verdict {
  who: string;
  state: 'approved' | 'changes_requested';
  at: string;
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
  await new MergeService({ repos: mdb.repos, git: fake, gitFor: { forProject: () => fake }, tasks, events }).afterRun(run);
  expect(mdb.repos.tasks.get(task.id)?.status).toBe('waiting');
  const link = mdb.repos.gitLinks.list({ project_id: projectId, kind: 'pull_request' }).find((l) => l.run_id === run.id)!;
  return { task, link };
}

/** Bitbucket's answers for any pull request, with the participants' verdicts as they are now. */
function bitbucket(verdicts: Verdict[]) {
  return new BitbucketProvider({
    workspace: 'acme',
    token: () => 'fake-bitbucket-token', // secret-scan: allow (fake)
    fetch: (url: string) => {
      const m = /\/pullrequests\/(\d+)(\/comments)?$/.exec(new URL(url).pathname);
      const body = !m
        ? { values: [] }
        : m[2]
          ? { values: [] }
          : {
              id: Number(m[1]),
              title: 't',
              state: 'OPEN',
              participants: verdicts.map((v) => ({
                user: { uuid: `{${v.who}}`, nickname: v.who },
                state: v.state,
                approved: v.state === 'approved',
                participated_on: v.at,
              })),
            };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    },
  });
}
const syncWith = (git: GitProvider) =>
  new ProviderSync({ repos: mdb.repos, gitFor: { forProject: () => git }, tasks, events });

it('"changes requested" after an approval of someone else is read, at whatever second it comes', async () => {
  let lost = 0;
  for (let second = 0; second < 20; second++) {
    const { task, link } = await openPull();
    const verdicts: Verdict[] = [{ who: 'kim', state: 'approved', at: '2026-12-20T10:00:00Z' }];
    const sync = syncWith(bitbucket(verdicts));
    await sync.syncProject(projectId);
    expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('approved');
    verdicts.push({
      who: 'dana',
      state: 'changes_requested',
      at: `2026-12-20T11:00:${String(second).padStart(2, '0')}Z`,
    });
    await sync.syncProject(projectId);
    if (!mdb.repos.tasks.get(task.id)?.handoff?.includes('changes requested')) lost++;
    mdb.repos.gitLinks.update(link.id, { state: 'closed' });
  }
  expect(lost).toBe(0);
});

it('control: the first verdict of a pull request is read', async () => {
  const { task } = await openPull();
  await syncWith(bitbucket([{ who: 'kim', state: 'approved', at: '2026-12-20T10:00:00Z' }])).syncProject(projectId);
  expect(mdb.repos.tasks.get(task.id)?.handoff).toContain('approved');
});
