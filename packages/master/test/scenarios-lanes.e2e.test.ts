// Parallel lanes on the real platform (SPEC §17.35, tasks 474–476 — testing session 49): master, in-process node and
// the mock Codex CLI as local processes (no Docker, no subscription). The owner allows lanes, opens two lanes with
// disjoint owned paths, and one scheduler pass starts a dev run per lane plus one for the main stream; every run's
// `vibem next` offers only its own task set, the pushed branches are merged into main, a lane run that touches a path
// outside its lane gets a run.lane_warning and a warning in its summary, the test session waits for the lanes, and the
// lanes close on their own once their task sets are done. Merge conflicts in a lane: scenarios-lanes-conflict.e2e.
import { afterEach, describe, it } from 'vitest';
import { twoLanes } from './scenarios/lanes.js';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const laneWorld = async () => {
  world = await createWorld({ files: { 'README.md': '# Demo\n', 'test.sh': 'exit 0\n' } });
  return world;
};

describe('parallel lanes on the platform (tasks 474–476)', () => {
  // Task 477: the first runs of a project on a node all need the repo mirror at once. The race was in the parallel
  // dev runs: each fresh node checks them up to the merges (the rest of the flow is the next test's).
  it(
    'two lanes + main stream on a fresh node (no mirror yet): all three parallel runs succeed (task 477)',
    { timeout: 180_000 },
    async () => {
      // The race was timing-dependent: two fresh nodes.
      for (let i = 0; i < 2; i++) {
        await twoLanes(await laneWorld(), { warm: false, full: false });
        await world?.close();
        world = undefined;
      }
    },
  );

  it(
    'two lanes + main stream: one pass starts three dev runs, each works its own set, all merged; warning, test exclusivity, auto-close',
    { timeout: 180_000 },
    async () => twoLanes(await laneWorld(), { warm: true, full: true }),
  );
});
