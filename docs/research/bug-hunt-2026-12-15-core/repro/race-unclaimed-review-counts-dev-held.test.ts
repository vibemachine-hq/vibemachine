// VM-1993 (race-): the scheduler's measure for further parallel test sessions (`testBacklog` = min(unclaimedReview,
// testableCount), app.ts) counts every review task an active run lists as claimed — also the tasks a dev run reviewed
// and merged per task (VM-1603) before going on with other work. With long dev runs in workflow.mode parallel the
// review queue is all "claimed", so a second test session never starts although test runs may verify every task.
// Expected (SPEC §17.35 "Parallel test sessions": "unclaimed" = in review and held by no active run — "a test session
// that took it, a dev or merge run still working on it"; per-task merges put review tasks on merge_to at once).
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { unclaimedReview } from '../../../../packages/master/src/tasks/test-scope.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
beforeEach(() => {
  // The repository clock near the real one (`unmergedReview` looks two days back from Date.now()).
  db = memoryDb(Date.now());
});
afterEach(() => db.close());

it('review tasks a running dev run already merged per task count as unclaimed test work', () => {
  const projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  db.repos.projects.update(projectId, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
  const d = db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  const reviewed: Task[] = [];
  for (const title of ['A', 'B', 'C', 'D']) {
    const t = db.repos.tasks.create({ project_id: projectId, title, status: 'review' } as never) as Task;
    db.repos.tasks.update(t.id, {
      merged: { workspace: { sha: 'a'.repeat(40), at: new Date().toISOString(), run_id: d.id, base: 'main', paths: [] } },
    } as never);
    reviewed.push(t);
  }
  // The dev run reviewed (and merged) four tasks and now builds a fifth.
  db.repos.runs.update(d.id, { task_ids: reviewed.map((t) => t.id) } as never);
  const testable = new TaskService({ db }).testableCount(projectId);
  expect(testable).toBe(4); // a test run may take every one of them…
  // …but the scheduler's measure says none waits, so no second session (target = ⌊min(0, 4) / 2⌋ = 0).
  expect(unclaimedReview(db.repos, projectId)).toBe(4);
});
