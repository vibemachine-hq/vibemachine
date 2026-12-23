// VM-2222: when a run that worked in two repos has the first one merged, the owner check's "How to get this build"
// section is replaced as a whole by that repo's "Now in main": the branch and commands of the repo that is not merged
// (its merge conflicted, or comes later) are gone, and the owner tests a build without that work.
// The same when one of two repos could not be pushed: the section names the pushed one only and no word on the other.
// Expected: SPEC "The build" (VM-276): the section says per repo where its work is; "a failed push says so".
import type { InboxItem, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { OwnerCheckBuilds } from '../../../../packages/master/src/tasks/owner-check-build.js';

let mdb: MasterDatabase;
let run: Run;
let task: Task;
let item: InboxItem;
let builds: OwnerCheckBuilds;
const branch = () => `vibem/run-${run.id}`;

beforeEach(async () => {
  mdb = memoryDb();
  const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  for (const name of ['web', 'api'])
    mdb.repos.repos.create({
      project_id: project.id,
      name,
      role: 'code',
      remote: `https://gitea.example.com/o/${name}.git`,
      merge_to: 'main',
    } as never);
  run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  task = mdb.repos.tasks.create({ project_id: project.id, title: 'Printer', key: 'SH-1' } as never) as Task;
  item = mdb.repos.inbox.create({
    project_id: project.id,
    type: 'owner_task',
    title: 'Owner check needed: SH-1 Printer',
    context: '## Steps for the owner\n1. Print\n\nAnswer **Done** when it works, or **Failed** with what you saw.',
    options: [],
    task_ids: [task.id],
    run_id: run.id,
    created_by: `run:${run.id}`,
  } as never);
  builds = new OwnerCheckBuilds({
    repos: mdb.repos,
    push: () =>
      Promise.resolve({
        run_id: run.id,
        at: '2026-12-01T18:20:00.000Z',
        repos: [
          { repo: 'web', branch: branch(), status: 'pushed', sha: 'a'.repeat(40), commits: 2, error: null },
          { repo: 'api', branch: branch(), status: 'pushed', sha: 'b'.repeat(40), commits: 1, error: null },
        ],
      }),
    sleep: () => Promise.resolve(),
  });
  await builds.afterWaitOwner(task, item.id, run.id);
});
afterEach(() => mdb.close());

const context = () => mdb.repos.inbox.get(item.id)!.context;
const merged = (repo: string, sha: string) =>
  builds.onMerged({
    run_id: run.id,
    data: { repo, branch: branch(), base: 'main', result: { status: 'merged', sha } },
  });

describe('owner-check build of a run with two repos', () => {
  it('control: before a merge both repos are named with their branch', () => {
    expect(context()).toContain('- `web`: branch');
    expect(context()).toContain('- `api`: branch');
  });

  it('after the merge of one repo the other one still says where its work is', () => {
    merged('web', 'c'.repeat(40));
    expect(context()).toContain('`cccccccccccc`');
    expect(context()).toContain('`api`');
  });

  it('a repo whose push failed is named too when the other one was pushed', async () => {
    const pushed = { repo: 'web', branch: branch(), status: 'pushed', sha: 'a'.repeat(40), commits: 2, error: null };
    const refused = { repo: 'api', branch: branch(), status: 'error', sha: null, commits: 0, error: 'push refused' };
    const push = () => Promise.resolve({ run_id: run.id, at: '2026-12-01T18:30:00.000Z', repos: [pushed, refused] });
    await new OwnerCheckBuilds({ repos: mdb.repos, push: push as never }).afterWaitOwner(task, item.id, run.id);
    expect(context()).toContain('- `web`: branch');
    expect(context()).toContain('`api`');
  });

  it('after both merges both commits are named', () => {
    merged('web', 'c'.repeat(40));
    merged('api', 'd'.repeat(40));
    expect(context()).toContain('`dddddddddddd`');
    expect(context()).toContain('`cccccccccccc`');
  });

  it('the clean-up of an older merged branch after the merge keeps the commit', () => {
    merged('web', 'c'.repeat(40));
    // runs/merge.ts cleanupConflictBranches: the same event type, run and repo, but another branch and no commit.
    builds.onMerged({
      run_id: run.id,
      data: { repo: 'web', branch: 'vibem/run-older', base: 'main', result: { status: 'branch_deleted' } },
    });
    expect(context()).toContain('`cccccccccccc`');
  });
});
