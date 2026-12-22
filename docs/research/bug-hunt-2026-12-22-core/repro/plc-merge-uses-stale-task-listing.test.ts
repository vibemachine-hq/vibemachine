// VM-2222: the end of a run's merge still acts on every task the run ever listed (`run.task_ids`), not on those it holds
// (`claimIds`): runs/merge.ts waitForMerge, settleGate and afterHoldAnswer. A task that was rejected while the run went on,
// and that another run reworked and merged on review meanwhile, then waits for the first run's held or conflicting branch,
// and a failed pre-merge gate or the owner's Decline sends the rework back to ready with an attempt counted. VM-2021 moved the other places
// (release, salvage, TaskService.waitForMerge) to claims and `superseded`; merge.ts was missed.
// Expected: tasks/claims.ts (VM-2021) "A rejection or steer ends the claim only"; SPEC §6.5 "After per-task merges" /
// VM-2000: a task whose work is on the merge branch stays test work and does not wait for the hold.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { MERGE_HOLD_GATE, MergeService } from '../../../../packages/master/src/runs/merge.js';
import { claimIds } from '../../../../packages/master/src/tasks/claims.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let projectId: string;
let cards: { title: string; context: string }[];
let gated: MergeService;
let tasks: TaskService;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const git = new FakeGitProvider();
  await git.createRepo({ name: 'p-workspace' });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  mdb.repos.repos.create({
    provider_access: true,
    project_id: projectId,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.fake/vibem/p-workspace.git',
  } as never);
  cards = [];
  tasks = new TaskService({ db: mdb, events });
  gated = new MergeService({
    repos: mdb.repos,
    git,
    tasks,
    events,
    hold: (c) => cards.push(c),
    branchPaths: async () => ['packages/shared/src/config/meta.ts'],
    changedPaths: async (_repo, _branch, sha) => (sha === 'b'.repeat(40) ? ['packages/shared/x.ts'] : ['README.md']),
    preGate: () => ({
      shared_paths: ['packages/shared/'],
      max_packages: null,
      max_tasks: null,
      commands: ['pnpm test'],
    }),
  });
});
afterEach(() => mdb.close());

const devRun = () => {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [],
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: 'running',
    branches: { workspace: `vibem/run-${r.id}` },
  } as never) as Run;
};
const by = (run: Run) => ({ kind: 'run' as const, actor: `run:${run.id}`, runId: run.id, mode: 'dev' as const });
const fresh = (t: Task) => mdb.repos.tasks.get(t.id) as Task;
const freshRun = (r: Run) => mdb.repos.runs.get(r.id) as Run;

/**
 * The first run hands `docs` in (merged on review), then `shared` (held for the pre-merge gate). Meanwhile a test run
 * rejects `docs`; the second run reworks it and its review merges the rework. Then the first run ends, its merge is held.
 */
async function world(firstDidDocs = true) {
  const mk = (title: string) => mdb.repos.tasks.create({ project_id: projectId, title } as never) as Task;
  const shared = mk('Change packages/shared');
  const docs = mk('Update the README');
  const first = devRun();
  if (firstDidDocs) {
    tasks.act(docs, 'start', by(first));
    expect((await gated.integrateTask(freshRun(first), fresh(docs), [{ repo: 'workspace', sha: 'a'.repeat(40) }]))[0]?.status).toBe('merged');
    tasks.act(fresh(docs), 'review', by(first), 'done');
    tasks.act(fresh(docs), 'reject', { kind: 'owner', actor: 'owner' }, 'the example is wrong');
    expect(claimIds(freshRun(first))).not.toContain(docs.id);
  }
  tasks.act(shared, 'start', by(first));
  expect((await gated.integrateTask(freshRun(first), fresh(shared), [{ repo: 'workspace', sha: 'b'.repeat(40) }]))[0]?.status).toBe('held');
  tasks.act(fresh(shared), 'review', by(first), 'done');
  const second = devRun();
  tasks.act(fresh(docs), 'start', by(second));
  expect((await gated.integrateTask(freshRun(second), fresh(docs), [{ repo: 'workspace', sha: 'c'.repeat(40) }]))[0]?.status).toBe('merged');
  tasks.act(fresh(docs), 'review', by(second), 'done');
  const ended = mdb.repos.runs.update(first.id, {
    status: 'succeeded',
    commits: [{ repo: 'workspace', sha: 'b'.repeat(40), message: 'shared' }],
  } as never) as Run;
  const res = await gated.afterRun(ended);
  expect(res.map((m) => m.result.status)).toEqual(['held']);
  expect(fresh(docs).merged?.workspace?.run_id).toBe(second.id);
  return { shared, docs, before: fresh(docs).attempts, hold: mdb.repos.tasks.getByKey(res[0]!.task!)! };
}

it('a rejected task that another run reworked and merged does not wait for the held merge', async () => {
  const { shared, docs, hold } = await world();
  expect(fresh(shared).depends_on).toContain(hold.id);
  expect(fresh(docs).status).toBe('review');
  expect(fresh(docs).depends_on, 'its work is on the merge branch: a test run can verify it now').not.toContain(hold.id);
});

it('a failed pre-merge gate does not send the other run’s merged rework back', async () => {
  const { shared, docs, hold, before } = await world();
  await gated.settleGate(
    hold,
    { result: 'failed', failures: [{ test: 'shared.test.ts' }] },
    { kind: 'owner', actor: 'owner' },
  );
  expect({ shared: fresh(shared).status, docs: fresh(docs).status, attempts: fresh(docs).attempts }).toEqual({
    shared: 'ready',
    docs: 'review',
    attempts: before,
  });
});

it("the owner's Decline does not send the other run’s merged rework back", async () => {
  const { shared, docs, before } = await world();
  await gated.afterHoldAnswer({
    type: 'approval',
    gate: MERGE_HOLD_GATE,
    title: cards[0]!.title,
    context: cards[0]!.context,
    answer: { option: 'decline', by: 'owner', at: new Date().toISOString() },
  } as never);
  expect({ shared: fresh(shared).status, docs: fresh(docs).status, attempts: fresh(docs).attempts }).toEqual({
    shared: 'ready',
    docs: 'review',
    attempts: before,
  });
});

/** The same one after the other, as in direct mode: the first run has ended (merge held) when a test run rejects `docs`. */
async function afterTheRun() {
  const mk = (title: string) => mdb.repos.tasks.create({ project_id: projectId, title } as never) as Task;
  const docs = mk('Update the README');
  const shared = mk('Change packages/shared');
  const first = devRun();
  tasks.act(docs, 'start', by(first));
  expect((await gated.integrateTask(freshRun(first), fresh(docs), [{ repo: 'workspace', sha: 'a'.repeat(40) }]))[0]?.status).toBe('merged');
  tasks.act(fresh(docs), 'review', by(first), 'done');
  tasks.act(fresh(shared), 'start', by(first));
  expect((await gated.integrateTask(freshRun(first), fresh(shared), [{ repo: 'workspace', sha: 'b'.repeat(40) }]))[0]?.status).toBe('held');
  tasks.act(fresh(shared), 'review', by(first), 'done');
  const ended = mdb.repos.runs.update(first.id, {
    status: 'succeeded',
    commits: [{ repo: 'workspace', sha: 'b'.repeat(40), message: 'shared' }],
  } as never) as Run;
  const res = await gated.afterRun(ended);
  expect(res.map((m) => m.result.status)).toEqual(['held']);
  const hold = mdb.repos.tasks.getByKey(res[0]!.task!)!;
  expect(fresh(docs).depends_on).not.toContain(hold.id);
  const test = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [docs.id],
  } as never);
  mdb.repos.runs.update(test.id, { status: 'running' } as never);
  tasks.act(fresh(docs), 'reject', { kind: 'run', actor: `run:${test.id}`, runId: test.id, mode: 'test' }, 'the example is wrong');
  mdb.repos.runs.update(test.id, { status: 'succeeded' } as never);
  const second = devRun();
  tasks.act(fresh(docs), 'start', by(second));
  expect((await gated.integrateTask(freshRun(second), fresh(docs), [{ repo: 'workspace', sha: 'c'.repeat(40) }]))[0]?.status).toBe('merged');
  tasks.act(fresh(docs), 'review', by(second), 'done');
  mdb.repos.runs.update(second.id, { status: 'succeeded' } as never);
  expect(fresh(docs)).toMatchObject({ status: 'review', merged: { workspace: { run_id: second.id } } });
  return { shared, docs, before: fresh(docs).attempts, hold };
}

it.each(['failed gate', 'Decline'])(
  'one run after the other: a %s of the ended run does not send back what a later run reworked and merged',
  async (how) => {
    const { shared, docs, before, hold } = await afterTheRun();
    if (how === 'failed gate')
      await gated.settleGate(
        hold,
        { result: 'failed', failures: [{ test: 'shared.test.ts' }] },
        { kind: 'owner', actor: 'owner' },
      );
    else
      await gated.afterHoldAnswer({
        type: 'approval',
        gate: MERGE_HOLD_GATE,
        title: cards[0]!.title,
        context: cards[0]!.context,
        answer: { option: 'decline', by: 'owner', at: new Date().toISOString() },
      } as never);
    expect({ shared: fresh(shared).status, docs: fresh(docs).status, attempts: fresh(docs).attempts }).toEqual({
      shared: 'ready',
      docs: 'review',
      attempts: before,
    });
  },
);

it('control: a task the first run never listed is left alone', async () => {
  const { shared, docs, hold } = await world(false);
  expect(fresh(docs).depends_on).not.toContain(hold.id);
  await gated.settleGate(
    hold,
    { result: 'failed', failures: [{ test: 'shared.test.ts' }] },
    { kind: 'owner', actor: 'owner' },
  );
  expect({ shared: fresh(shared).status, docs: fresh(docs).status }).toEqual({ shared: 'ready', docs: 'review' });
});
