// VM-1993: a lane paused on its own merge conflict (merge task M1) is re-pointed to a second, unrelated conflict (M2,
// another stream's run touching a file the lane owns); when M2's merge run lands the lane resumes although M1, its
// own conflict, is still unresolved, and the lane's next dev run works without it.
// Expected: SPEC §17.35 (lanes, VM-480): a conflict pauses the run's lane "until the branch of the run that worked on
// the merge task lands in its merge branch"; only a merge run's own re-conflict re-points the lanes.
import { DEFAULT_CONFIG } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { LaneService } from '../../../../packages/master/src/lanes/index.js';

let mdb: MasterDatabase;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

describe('VM-1993 lane pause re-pointed by another conflict', () => {
  it('the lane stays paused while its own merge task M1 is open, after M2 landed', () => {
    const lanes = new LaneService({
      db: mdb,
      events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }),
      config: () => ({ ...DEFAULT_CONFIG, workflow: { mode: 'direct', max_dev_runs: 3, max_merge_test_runs: 1 } }),
    });
    const project = mdb.repos.projects.get(projectId)!;
    const t = (title: string, type = 'feature') =>
      mdb.repos.tasks.create({ project_id: projectId, title, type, status: 'ready' } as never);
    const lane = lanes.open(
      project,
      { name: 'Web', tasks: [t('w1').key, t('w2').key], owned_paths: ['web/**'], justification: 'disjoint packages' },
      { actor: 'owner', kind: 'owner' },
    );
    const m1 = t('merge lane run', 'merge');
    const m2 = t('merge main run', 'merge');
    const pausedOn = () => lanes.openLanes(projectId).find((l) => l.id === lane.id)!.paused?.task_id ?? null;

    lanes.pauseForConflict({ project_id: projectId, lane_id: lane.id }, m1.key, ['web/a.ts']);
    expect(pausedOn(), 'sanity: the lane pauses on its own conflict').toBe(m1.id);
    // A main-stream run conflicts on another file the lane owns.
    lanes.pauseForConflict({ project_id: projectId, lane_id: null }, m2.key, ['web/b.ts']);
    // M2's merge run lands; M1 is still ready (nobody resolved the lane's own conflict).
    lanes.resumeMerged({ project_id: projectId, task_ids: [m2.id] }, ['main']);
    expect(mdb.repos.tasks.get(m1.id)!.status).toBe('ready');
    expect(pausedOn(), 'the lane resumed with its own conflict M1 unresolved').toBe(m1.id);
  });
});
