// VM-1993 (race-): a dev run that was steered off a task (rejected, then reworked and merged per task by another run)
// still lists it in task_ids. When that old run ends lost or failed, its run end treats the task as its own: the
// review is sent back to ready ("its work is not in the merge branch") and a salvage makes it wait for the salvaged
// branch's merge task. Expected (release.ts reopenUnmergedReview / salvage mergeTasks doc, SPEC §6.5 "After per-task
// merges", VM-1789): tasks whose work is on the merge branch already stay test work; only this run's unmerged work moves.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunSalvage } from '../../../../packages/master/src/runs/salvage.js';
import { reconcileOrphanTasks, releaseRunTasks, reopenUnmergedReview } from '../../../../packages/master/src/tasks/release.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let events: EventBus;
const T0 = Date.parse('2026-12-01T08:00:00.000Z');

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
});
afterEach(() => mdb.close());

/**
 * Old dev run D started T, reviewed it and merged it per task; a test run rejected T; dev run E reworked T, merged it
 * per task (the record names E) and ended; T waits in review for a test session. D went on with other work and
 * still lists T. Then D ends `status`.
 */
function world(status: Run['status']) {
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Reworked after a rejection' } as never) as Task;
  const run = (taskIds: string[], st: Run['status']) => {
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: st,
      node_id: node.id,
      task_ids: taskIds,
    } as never) as Run;
    return mdb.repos.runs.update(r.id, {
      branches: { workspace: `vibem/run-${r.id}` },
      commits: [{ repo: 'workspace', sha: 'a'.repeat(40), message: 'feat: work' }],
      ended_at: new Date(T0).toISOString(),
    } as never) as Run;
  };
  const d = run([t.id], 'running');
  const e = run([t.id], 'succeeded');
  mdb.repos.tasks.update(t.id, {
    status: 'review',
    attempts: 1,
    handoff: 'Rejected (attempt 1): acceptance 1 fails\n\nReworked by E: fixed the button.',
    merged: {
      workspace: { sha: 'e'.repeat(40), at: new Date(T0).toISOString(), run_id: e.id, base: 'main', paths: ['a.ts'] },
    },
  } as never);
  const ended = mdb.repos.runs.update(d.id, { status } as never) as Run;
  return { node, project, t, d: ended, e };
}

describe('the run end of a run steered off a task moves the task another run reworked and merged (VM-1993)', () => {
  it('a failed old run does not send the merged rework back to ready (reopenUnmergedReview)', () => {
    const { t, d } = world('failed');
    const moved = reopenUnmergedReview({ repos: mdb.repos, events, now: () => T0 }, d, 'exit code 1');
    expect(moved.map((x) => x.key)).toEqual([]);
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'review' });
  });

  it("a lost old run's salvage does not make the merged rework wait for the salvaged branch", () => {
    const { node, project, t, d } = world('lost');
    // The run end ran first (RunService.endRecord): with the bug it already sent T back to ready.
    reopenUnmergedReview({ repos: mdb.repos, events, now: () => T0 }, d, 'node restarted');
    const salvage = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => T0,
      tasks: new TaskService({ db: mdb, events }),
    });
    salvage.onSalvaged(node.id, {
      type: 'run.salvaged',
      run_id: d.id,
      at: new Date(T0).toISOString(),
      pushed: [
        {
          repo: 'workspace',
          branch: `vibem/run-${d.id}`,
          commits: [{ sha: 'f'.repeat(40), message: 'feat: other work of the old run' }],
        },
      ],
      errors: [],
    });
    const merge = mdb.repos.tasks.list(project.id).find((x) => x.type === 'merge');
    expect(merge).toBeDefined(); // the old run's leftover work does get its merge task…
    // …but the task E reworked and merged is test work now, not behind the old run's branch.
    expect(mdb.repos.tasks.get(t.id)).toMatchObject({ status: 'review', depends_on: [] });
    expect(new TaskService({ db: mdb }).next(project.id, 'test').task?.id).toBe(t.id);
  });
});

describe('the run end of the run holding a task skips the release while a steered-off run still lists it (VM-1993)', () => {
  it('a lost run releases its in-progress task although the test run that rejected it earlier still runs', () => {
    const project = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Rejected, then retaken' } as never) as Task;
    const mk = (mode: Run['mode'], status: Run['status']) =>
      mdb.repos.runs.create({
        project_id: project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
        task_ids: [t.id],
      } as never) as Run;
    // Test session X rejected T (it stays in X's task_ids) and goes on verifying other tasks; dev run E took T.
    mk('test', 'running');
    const e = mk('dev', 'running');
    mdb.repos.tasks.update(t.id, { status: 'in_progress', attempts: 1 } as never);
    // E's node restarted: E is lost while building T.
    const lost = mdb.repos.runs.update(e.id, { status: 'lost' } as never) as Run;
    const released = releaseRunTasks({ repos: mdb.repos, events, now: () => T0 }, lost, 'the node restarted');
    // The periodic orphan sweep does not pick it up either while X runs.
    const swept = reconcileOrphanTasks({ repos: mdb.repos, events, now: () => Date.now() + 3_600_000 }, 0);
    expect({ released: released.map((x) => x.id), swept: swept.map((x) => x.id), status: mdb.repos.tasks.get(t.id)!.status }).toEqual({
      released: [t.id],
      swept: [],
      status: 'ready',
    });
  });
});
