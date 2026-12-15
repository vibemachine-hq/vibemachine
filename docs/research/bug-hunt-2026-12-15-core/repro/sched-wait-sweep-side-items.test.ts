// VM-1993: the once-after-start sweep of stuck-placement items (VM-948) runs at the end of the first work pass with only
// the work streams as `live`, before the side pass looked at design variants: a variant's item raised before a master
// restart is resolved although the variant still waits (and is raised again after placement_wait_minutes).
// Expected: scheduler/service.ts SchedulerOptions.placementWait: `sweep` resolves only items of episodes that ended
// while the master was down.
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { placementWaitKey } from '../../../../packages/master/src/scheduler/placement-wait.js';
import { Scheduler } from '../../../../packages/master/src/scheduler/service.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

it('a design variant still waiting for a node keeps its placement item across a restart', async () => {
  const p = mdb.repos.projects.create({ slug: 'p', name: 'P' } as never) as Project;
  const variant = mdb.repos.tasks.create({ project_id: p.id, title: 'variant A', status: 'ready' } as never);
  const key = placementWaitKey(p.id, { mode: 'design' });
  // Open before the restart: the variant waited for a node then and still does.
  const open = new Set<string>([key]);
  const resolved: string[] = [];
  const s = new Scheduler({
    repos: mdb.repos,
    runs: {
      start: () =>
        Promise.reject(new Error('no node can take the run: pi: not enough allocatable resources (memory 4096 MB)')),
    } as never,
    // No work-slot work: the only waiting work is the design variant of the side slot.
    selectMode: () => ({ mode: null, reason: 'no work in any mode' }),
    designVariants: () => [{ task: variant.key, variant: null }],
    variantRuns: () => 0,
    placementWait: {
      raise: (_p, stream) => void open.add(placementWaitKey(p.id, stream)),
      resolve: (_p, stream) => {
        const k = placementWaitKey(p.id, stream);
        if (open.delete(k)) resolved.push(k);
      },
      sweep: (live) => {
        for (const k of [...open]) {
          if (live.has(k)) continue;
          open.delete(k);
          resolved.push(k);
        }
      },
    },
  });
  const pass = await s.tick();
  expect(pass.refused.some((r) => /design variant run/.test(r.reason))).toBe(true);
  expect(resolved, 'the item of a variant that still waits was resolved by the start-up sweep').toEqual([]);
  expect(open.has(key)).toBe(true);
});
