// VM-1993 (bug hunt 2026-12-15, git): a run's run-end merge is held (pre-merge gate VM-1702, or untrusted input VM-856)
// while some of its tasks were already merged on review (VM-1603). A failed gate (settleGate) or the owner's Decline
// rejects EVERY review/verified task of the run, also those whose work is in merge_to, telling them "the work of run X
// was not merged": merged work is redone. Expected: SPEC §6.5 "After per-task merges": tasks merged on review "are test
// work at once" and a failed run "loses at most its current task" (VM-1789 fixed the same for failed/lost runs).
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { MERGE_HOLD_GATE, MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let git: FakeGitProvider;
let events: EventBus;
let projectId: string;
let cards: { title: string; context: string }[];
let gated: MergeService;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
  cards = [];
  gated = new MergeService({
    repos: mdb.repos,
    git,
    tasks: new TaskService({ db: mdb, events }),
    events,
    hold: (c) => cards.push(c),
    // The leftovers (task B) touch a shared area: the run-end merge needs the gate.
    branchPaths: async () => ['packages/shared/src/config/meta.ts'],
    changedPaths: async (_repo, _branch, sha) => (sha === 'a'.repeat(40) ? ['README.md'] : ['packages/shared/x.ts']),
    preGate: () => ({ shared_paths: ['packages/shared/'], max_packages: null, max_tasks: null, commands: ['pnpm test'] }),
  });
});
afterEach(() => mdb.close());

/** A dev run with task A merged on review (its paths need no gate) and task B held for the gate, then ended. */
async function heldRun(): Promise<{ run: Run; a: Task; b: Task; hold: Task }> {
  const mk = (title: string) =>
    mdb.repos.tasks.update(mdb.repos.tasks.create({ project_id: projectId, title } as never).id, {
      status: 'in_progress',
    }) as Task;
  const a = mk('Task A (README only)');
  const b = mk('Task B (touches packages/shared)');
  const created = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [a.id, b.id],
  } as never);
  const branch = `vibem/run-${created.id}`;
  const running = mdb.repos.runs.update(created.id, { status: 'running', branches: { workspace: branch } } as never) as Run;
  // Review A: merged now (VM-1603). Review B: held for the pre-merge gate (VM-1702), its work merges at run end.
  const ra = await gated.integrateTask(running, a, [{ repo: 'workspace', sha: 'a'.repeat(40) }]);
  expect(ra[0]?.status).toBe('merged');
  mdb.repos.tasks.update(a.id, { status: 'review' });
  const rb = await gated.integrateTask(running, b, [{ repo: 'workspace', sha: 'b'.repeat(40) }]);
  expect(rb[0]?.status).toBe('held');
  mdb.repos.tasks.update(b.id, { status: 'review' });
  const run = mdb.repos.runs.update(created.id, {
    status: 'succeeded',
    commits: [
      { repo: 'workspace', sha: 'b'.repeat(40), message: 'B' },
      { repo: 'workspace', sha: 'a'.repeat(40), message: 'A' },
    ],
  } as never) as Run;
  const res = await gated.afterRun(run);
  expect(res.map((m) => m.result.status)).toEqual(['held']);
  return { run, a: mdb.repos.tasks.get(a.id)!, b: mdb.repos.tasks.get(b.id)!, hold: mdb.repos.tasks.getByKey(res[0]!.task!)! };
}

describe('a held run-end merge and the tasks merged on review', () => {
  it('a failed pre-merge gate keeps the task whose work merged on review in review', async () => {
    const { a, b, hold } = await heldRun();
    expect(a.merged?.workspace?.run_id).toBeDefined();
    await gated.settleGate(hold, { result: 'failed', failures: [{ test: 'shared.test.ts' }] }, { kind: 'owner', actor: 'owner' });
    // B's work never reached merge_to: back to ready is right. A's work IS in merge_to.
    expect({ a: mdb.repos.tasks.get(a.id)?.status, b: mdb.repos.tasks.get(b.id)?.status }).toEqual({
      a: 'review',
      b: 'ready',
    });
  });

  it("the owner's Decline on the held card keeps the task whose work merged on review in review", async () => {
    const { a, b } = await heldRun();
    expect(cards).toHaveLength(1);
    await gated.afterHoldAnswer({
      type: 'approval',
      gate: MERGE_HOLD_GATE,
      title: cards[0]!.title,
      context: cards[0]!.context,
      answer: { option: 'decline', by: 'owner', at: new Date().toISOString() },
    } as never);
    expect({ a: mdb.repos.tasks.get(a.id)?.status, b: mdb.repos.tasks.get(b.id)?.status }).toEqual({
      a: 'review',
      b: 'ready',
    });
  });
});
