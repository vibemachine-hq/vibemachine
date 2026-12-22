// VM-2222: an `auto` mirror is never pushed for work that merged on review (per-task merge, VM-1603, the normal way of a
// dev run). `MirrorTriggers` listens to `run.merged` with status merged/fast_forward only; a merge on review publishes
// `task.merged`, and the run end finds nothing left to merge (`run.merged` with `up_to_date`), so the mirror stays behind
// until some later run-end merge moves the branch. Sibling of VM-1998 (pipeline merge triggers, fixed there).
// Expected (SPEC §17.33): "`auto` mirrors follow every merge into `merge_to`".
import type { Run, Task } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { MirrorTriggers } from '../../../../packages/master/src/git/mirrors.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const SHA = 'a'.repeat(40);
let mdb: MasterDatabase;
let git: FakeGitProvider;
let merges: MergeService;
let projectId: string;
/** Mirror pushes the master queued, `<mirror>:<branch>`. */
let queued: string[];
/** Merge events in order, `<type>:<status>`. */
let seen: string[];

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-app' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'app',
    role: 'code',
    remote: 'http://git.fake/vibem/p-app.git',
    // A private backup mirror: pushed without asking.
    mirrors: [{ name: 'backup', url: 'https://git.example.com/backup/app.git', auto: true, public: false }],
  } as never);
  queued = [];
  seen = [];
  const mirrors = new MirrorTriggers({
    repos: mdb.repos,
    jobs: {
      enqueue: (input) => {
        const p = input.params as { mirror: string; branch: string };
        queued.push(`${p.mirror}:${p.branch}`);
        return { job: { id: 'J' } as never, created: true };
      },
    },
    ask: () => undefined,
  });
  // As app.ts wires it: every event of the bus.
  events.subscribe((e) => {
    const row = e.type === 'activity' ? (e.data as { type?: string; data?: never }) : null;
    const d = row?.data as { result?: { status?: string }; repos?: { status: string }[] } | undefined;
    if (row?.type === 'run.merged') seen.push(`run.merged:${d?.result?.status}`);
    if (row?.type === 'task.merged') seen.push(`task.merged:${d?.repos?.[0]?.status}`);
    mirrors.onEvent(e);
  });
  merges = new MergeService({ repos: mdb.repos, git, tasks: new TaskService({ db: mdb, events }), events });
});
afterEach(() => mdb.close());

/** A running dev run with one task in progress and its commit on the run branch. */
function devRun(): { run: Run; task: Task } {
  const created = mdb.repos.tasks.create({ project_id: projectId, title: 'Add a page' } as never);
  const task = mdb.repos.tasks.update(created.id, { status: 'in_progress' }) as Task;
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [task.id],
  } as never);
  const run = mdb.repos.runs.update(r.id, {
    status: 'running',
    branches: { app: `vibem/run-${r.id}` },
    commits: [{ repo: 'app', sha: SHA, message: 'work' }],
  } as never) as Run;
  return { run, task };
}
const ended = (run: Run) => mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run;

it('an auto mirror gets the merge of a task merged on review', async () => {
  const { run, task } = devRun();
  const res = await merges.integrateTask(run, task, [{ repo: 'app', sha: SHA }]);
  expect(res.map((r) => r.status)).toEqual(['merged']);
  mdb.repos.tasks.update(task.id, { status: 'review' });
  // The run ends: its branch is in main already.
  git.mergeOutcomes.set(`p-app:${run.branches!.app}`, { status: 'up_to_date' });
  await merges.afterRun(ended(run));
  expect(seen).toEqual(['task.merged:merged', 'run.merged:up_to_date']);
  expect(queued).toContain('backup:main');
});

it('control: the same work merged at the run end is pushed', async () => {
  const { run } = devRun();
  await merges.afterRun(ended(run));
  expect(seen).toEqual(['run.merged:merged']);
  expect(queued).toEqual(['backup:main']);
});
