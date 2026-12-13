// VM-1721 bug hunt (runs): a dev run that ends failed/lost puts ALL its review tasks back to ready (VM-632), also
// those whose work merged into merge_to on review already (per-task merge, VM-1603/1605). SPEC §6.5 "After per-task
// merges": "A failed run still does not merge, but loses at most its current task" and a lost run's "tasks merged on
// review neither wait for that task nor for the salvage: they are test work at once". Here they are redone instead.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { reopenUnmergedReview } from '../../../../packages/master/src/tasks/release.js';

let db: MasterDatabase;
let events: EventBus;
let projectId: string;

beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => db.close());

describe('failed/lost dev run and tasks merged on review (VM-1603/1605 vs VM-632)', () => {
  for (const status of ['failed', 'lost'] as const) {
    it(`a ${status} dev run keeps its review task whose work merged per task in review`, () => {
      const run = db.repos.runs.create({
        project_id: projectId,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never) as Run;
      const merged = db.repos.tasks.create({ project_id: projectId, title: 'merged on review' } as never) as Task;
      db.repos.tasks.update(merged.id, {
        status: 'review',
        handoff: 'done, merged on review',
        merged: {
          workspace: { sha: 'a'.repeat(40), at: new Date().toISOString(), run_id: run.id, base: 'main', paths: ['x.ts'] },
        },
      } as never);
      const current = db.repos.tasks.create({ project_id: projectId, title: 'current' } as never) as Task;
      db.repos.tasks.update(current.id, { status: 'review' } as never);
      const ended = db.repos.runs.update(run.id, { status, task_ids: [merged.id, current.id] } as never) as Run;

      reopenUnmergedReview({ repos: db.repos, events }, ended, 'exit 1');

      // Its work is on merge_to already: it stays test work.
      expect(db.repos.tasks.get(merged.id)!.status).toBe('review');
      // The unmerged one goes back to ready as before (VM-632).
      expect(db.repos.tasks.get(current.id)!.status).toBe('ready');
    });
  }
});
