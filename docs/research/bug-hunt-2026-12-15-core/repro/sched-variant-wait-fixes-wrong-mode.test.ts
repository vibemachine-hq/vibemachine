// VM-1993: the stuck-placement item of a design variant (VM-948, stream mode `design`) offers fixes for a mode that no
// longer runs: variant runs are dev runs since VM-1839, so the refusal says "dev runs not allowed" but "Allow design runs
// on <node>" adds `design` to runtime.allowed_modes, and "Start … now" starts a plain dev run that never takes the variant.
// Expected (placement-wait-fixes.ts header: `allow` adds "the item's mode" so the scheduler can place the run; `start`
// starts "a run of the mode (and lane)" — the waiting work): the fix lets the waiting variant run start.
import type { InboxItem, Project, RunStart } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { HealthItems } from '../../../../packages/master/src/inbox/health.js';
import { PlacementWaitFixes } from '../../../../packages/master/src/scheduler/placement-wait-fixes.js';
import { placementWaitItem } from '../../../../packages/master/src/scheduler/placement-wait.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

it('the fixes of a waiting design variant act on dev runs and on the variant itself', async () => {
  const p = mdb.repos.projects.create({ slug: 'p', name: 'P' } as never) as Project;
  const variant = mdb.repos.tasks.create({ project_id: p.id, title: 'Page — variant A', status: 'ready' } as never);
  const pi = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  // What the side pass records for the variant's dev run (startSide → noteWait with stream mode `design`).
  const item = placementWaitItem({
    project: p,
    stream: { mode: 'design' },
    reason: 'no node can take the run: pi: dev runs not allowed (node setting runtime.allowed_modes)',
    since: Date.now() - 20 * 60_000,
    nodeIds: new Map([['pi', pi.id]]),
    forceNode: 'pi',
    waiting: [variant.key],
  });
  const raised = new HealthItems({ repos: mdb.repos }).raise({ ...item, project_id: p.id, urgency: 'urgent' }).item;
  const allowed: string[] = [];
  const started: RunStart[] = [];
  const fixes = new PlacementWaitFixes({
    repos: mdb.repos,
    allowMode: (_n, mode) => void allowed.push(mode),
    start: (_p, body) => {
      started.push(body);
      return Promise.resolve({ id: 'r1', status: 'queued' } as never);
    },
    // As app.ts wires it (VM-2041): the design variant that waits now.
    sideWork: () => ({ task: variant.key, variant: null }),
    note: () => undefined,
  });
  const answer = (option: string) =>
    mdb.repos.inbox.update(raised.id, {
      status: 'answered',
      answer: { option, text: null, by: 'owner', at: new Date().toISOString() },
    }) as InboxItem;

  expect(raised.options.map((o) => o.key)).toContain(`allow:${pi.id}`);
  await fixes.onAnswered(answer(`allow:${pi.id}`));
  // The refusal names dev runs; allowing `design` changes nothing for the variant's dev run.
  expect.soft(allowed, 'the fix allowed a mode the variant run does not use').toEqual(['dev']);

  await fixes.onAnswered(answer(`start:${pi.id}`));
  // A plain dev run never takes a design variant ("only the run started for it takes it").
  expect(started.at(-1), 'the forced start is not the waiting variant').toMatchObject({ task: variant.key });
});
