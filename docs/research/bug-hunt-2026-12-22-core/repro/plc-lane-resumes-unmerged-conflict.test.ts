// VM-2222: a merge run claims every ready merge task at dispatch (VM-327). When it blocks one of them (its prompt says so
// for a conflict that needs a product decision) or is stopped at its time limit before it, its branch still merges, and
// `resumeMerged` (lanes/service.ts) takes every task the run claimed for merged: a lane paused on the conflict that is
// still open resumes too. Its next dev run starts without the lane's own earlier work, which is on the unmerged branch.
// Expected: SPEC §17.35: a lane stays paused "until the branch of the run that worked on the merge task lands in its
// merge branch"; "the lane resumes only when every merge task it waits for landed or finished" (VM-2042).
import type { Run, Task, WorkMode } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { LaneService } from '../../../../packages/master/src/lanes/index.js';
import { PromptService } from '../../../../packages/master/src/prompts/service.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { releaseRunTasks } from '../../../../packages/master/src/tasks/release.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { DEFAULT_CONFIG } from '../../../../packages/shared/src/index.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let tasks: TaskService;
let lanes: LaneService;
let merges: MergeService;
let projectId: string;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  } as never);
  tasks = new TaskService({ db: mdb, events });
  lanes = new LaneService({
    db: mdb,
    events,
    config: () => ({
      ...DEFAULT_CONFIG,
      workflow: { mode: 'direct', max_dev_runs: 3, max_merge_test_runs: 1, max_review_tasks: 15 },
    }),
  });
  // The lane hooks as app.ts wires them.
  merges = new MergeService({
    repos: mdb.repos,
    git,
    tasks,
    prompts: new PromptService({ db: mdb, events }),
    events,
    onConflict: (run, task, files) => void lanes.pauseForConflict(run, task, files),
    onMerged: (run, bases) => void lanes.resumeMerged(run, bases),
  });
});
afterEach(() => mdb.close());

function newRun(mode: WorkMode, laneId: string | null = null): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    ...(laneId ? { lane_id: laneId } : {}),
  } as never);
  return r as Run;
}
/** The run ends with a commit on its branch; its tasks still in progress go back to ready, then its branch merges. */
async function end(run: Run, status: Run['status']): Promise<string[]> {
  const ended = mdb.repos.runs.update(run.id, {
    status,
    ended_at: new Date().toISOString(),
    branches: { workspace: `vibem/run-${run.id}` },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'work' }],
  } as never) as Run;
  releaseRunTasks({ repos: mdb.repos }, ended, status);
  return (await merges.afterRun(mdb.repos.runs.get(run.id) as Run)).map((m) => m.result.status);
}
/** A lane whose run ended with a merge conflict on a file of the lane: it is paused on the merge task. */
async function pausedLane(name: string, dir: string) {
  const work = mdb.repos.tasks.create({ project_id: projectId, title: `${name} work`, status: 'ready' } as never) as Task;
  const lane = lanes.open(
    mdb.repos.projects.get(projectId)!,
    { name, tasks: [work.key], owned_paths: [`${dir}/**`], justification: 'disjoint packages, no dependencies' },
    { actor: 'owner', kind: 'owner' },
  );
  const run = newRun('dev', lane.id);
  git.mergeOutcomes.set(`p-workspace:vibem/run-${run.id}`, { status: 'conflict', files: [`${dir}/a.ts`] });
  expect(await end(run, 'succeeded')).toEqual(['conflict']);
  const merge = mdb.repos.tasks.get(paused(lane.id)!)!;
  expect(merge.title).toContain(run.id);
  return { lane, merge, branch: `vibem/run-${run.id}` };
}
const paused = (laneId: string) => lanes.openLanes(projectId).find((l) => l.id === laneId)!.paused?.task_id ?? null;

/** Two lanes, each paused on its own conflict; one merge run claims both merge tasks, as the dispatcher does. */
async function world() {
  const web = await pausedLane('Web', 'web');
  const docs = await pausedLane('Docs', 'docs');
  const run = newRun('merge');
  const who = { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'merge' } as const;
  for (const m of [web.merge, docs.merge]) tasks.act(m, 'start', who, 'started by the master', { atDispatch: true });
  const act = (id: string, action: 'review' | 'block', note: string) =>
    tasks.act(mdb.repos.tasks.get(id)!, action, who, note);
  act(web.merge.id, 'review', 'resolved web/a.ts: kept both sides');
  return { web, docs, run, act };
}

describe('a merge run that left one of its two merge tasks open', () => {
  it.each([
    ['blocked it for a decision of the owner and finished', 'succeeded' as const, true],
    ['was stopped at its time limit before it', 'stopped' as const, false],
  ])('%s: the lane of the open conflict stays paused', async (_why, status, block) => {
    const { web, docs, run, act } = await world();
    if (block) act(docs.merge.id, 'block', 'the owner has to choose a side');
    // merge_to does not contain the docs branch.
    git.deleteOutcomes.set(`p-workspace:${docs.branch}`, 'not_merged');
    expect(await end(run, status)).toEqual(['merged']);
    expect(mdb.repos.tasks.get(docs.merge.id)?.status).toBe(block ? 'blocked' : 'ready');
    expect({ web: paused(web.lane.id), docs: paused(docs.lane.id) }).toEqual({ web: null, docs: docs.merge.id });
  });
});

it('control: a merge run that resolved both resumes both lanes', async () => {
  const { web, docs, run, act } = await world();
  act(docs.merge.id, 'review', 'resolved docs/a.ts');
  expect(await end(run, 'succeeded')).toEqual(['merged']);
  expect({ web: paused(web.lane.id), docs: paused(docs.lane.id) }).toEqual({ web: null, docs: null });
});

it('control: a merge task the run handed to nobody but merged anyway resumes its lane (VM-195)', async () => {
  const { web, docs, run } = await world();
  // merge_to contains the docs branch: the master puts its merge task to review itself.
  expect(await end(run, 'stopped')).toEqual(['merged']);
  expect(mdb.repos.tasks.get(docs.merge.id)?.status).toBe('review');
  expect({ web: paused(web.lane.id), docs: paused(docs.lane.id) }).toEqual({ web: null, docs: null });
});
