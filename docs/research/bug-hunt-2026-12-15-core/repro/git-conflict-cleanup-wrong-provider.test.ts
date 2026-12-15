// VM-1993 (bug hunt 2026-12-15, git): MergeService.cleanupConflictBranches (task 300, VM-195) deletes merged conflict
// branches and settles their stale merge tasks with `this.opts.git`, the master's DEFAULT provider, while the merge
// itself uses the project's provider (`gitFor.forProject`, VM-1358 per-project git integrations). For a project on
// another integration the cleanup asks the wrong host: the branch stays and its merge task stays ready, so a merge run
// picks up a branch that is already in merge_to. Expected (merge.ts settleMergeTasks doc, VM-195): "it goes to review
// for the test run — never to another merge run".
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let defaultGit: FakeGitProvider;
let projectGit: FakeGitProvider;
let merges: MergeService;

beforeEach(async () => {
  // Cleanup looks at merge tasks updated in the last 14 days of real time.
  mdb = memoryDb(Date.now());
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  defaultGit = new FakeGitProvider(); // the master's default provider (another host)
  projectGit = new FakeGitProvider(); // the project's own git integration
  await projectGit.createRepo({ name: 'p-workspace' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://git.example.com/shop/p-workspace.git',
  } as never);
  merges = new MergeService({
    repos: mdb.repos,
    git: defaultGit,
    gitFor: { forProject: () => projectGit } as never,
    tasks: new TaskService({ db: mdb, events }),
    events,
  });
});
afterEach(() => mdb.close());

function endedRun(mode: 'dev' | 'merge', taskIds: string[] = []): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: 'succeeded',
    branches: { workspace: `vibem/run-${r.id}` },
    commits: [{ repo: 'workspace', sha: 'c0', message: 'work' }],
  } as never) as Run;
}

describe('conflict branch cleanup on a project with its own git integration', () => {
  it('settles the stale merge task of a branch merge_to now contains (VM-195)', async () => {
    const run = endedRun('dev');
    const branch = `vibem/run-${run.id}`;
    projectGit.mergeOutcomes.set(`p-workspace:${branch}`, { status: 'conflict', files: ['a.ts'] });
    const [m] = await merges.afterRun(run);
    const task = mdb.repos.tasks.getByKey(m!.task!)!;
    expect(task.status).toBe('ready');
    // A merge run resolved it and ended without `task review`; its own branch merges into main, which now contains the
    // conflicting branch.
    await merges.afterRun(endedRun('merge', [task.id]));
    expect({
      deleted_on_project_host: projectGit.deleted.map((d) => d.branch),
      asked_default_host: defaultGit.calls.filter((c) => c.startsWith('deleteMergedBranch')),
      merge_task: mdb.repos.tasks.get(task.id)!.status,
    }).toEqual({ deleted_on_project_host: [branch], asked_default_host: [], merge_task: 'review' });
  });
});
