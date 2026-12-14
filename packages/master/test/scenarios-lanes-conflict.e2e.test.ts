// Parallel lanes on the real platform (SPEC §17.35, tasks 474–476, split from scenarios-lanes.e2e for the per-file
// time budget, VM-1932): a due test session waits for the lane runs; a merge conflict pauses the lane until its merge
// task's branch lands in main (VM-480), and a paused lane does not stall the loop (task 478).
import { afterEach, describe, expect, it } from 'vitest';
import { allowLanes, conflictInLane, devScenario, laneOf, openLane } from './scenarios/lanes.js';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

/** A lane run conflicts with the owner's change on main (`conflictInLane`). */
const conflictWorld = async () => {
  world = await createWorld({
    files: { 'README.md': '# Demo\n', 'src/shared.txt': 'original\n', 'test.sh': 'exit 0\n' },
  });
  return world;
};

describe('parallel lanes on the platform: test sessions and conflicts (tasks 474–478)', () => {
  it(
    'a due test session waits until every lane run ended; nothing starts beside it',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      const w = world;
      await allowLanes(w, 2);
      const a = await w.addTask('Lane A work');
      const r = await w.addTask('Already implemented');
      await openLane(w, { name: 'Alpha', tasks: [a.key], owned_paths: ['src/a/**'] });
      // r is in review (a test session is due), a is ready in lane A.
      expect((await w.api('POST', `/tasks/${r.key}/start`, {})).status).toBeLessThan(300);
      expect((await w.api('POST', `/tasks/${r.key}/review`, { note: 'done' })).status).toBeLessThan(300);
      w.byMode = { test: 'loop-test' };
      w.director = (spec, mode) =>
        mode === 'dev' ? devScenario({ 'src/a/feature.txt': `lane ${laneOf(w, spec)}` }) : undefined;
      // Whatever the first pass picks, a test run never shares a pass with a dev run.
      const seen: string[][] = [];
      for (let i = 0; i < 4 && w.task(a.key).status !== 'done'; i++) {
        const pass = await w.tick();
        seen.push(pass.map((x) => x.mode));
        if (pass.some((x) => x.mode === 'test')) expect(pass).toHaveLength(1);
      }
      expect(seen.flat()).toContain('dev');
      expect(seen.flat()).toContain('test');
    },
  );

  it(
    'merge conflict of a lane run: the lane pauses (no new lane run), the merge run takes the main stream, the lane resumes when its branch lands (VM-480)',
    { timeout: 180_000 },
    async () => {
      const w = await conflictWorld();
      const { laneId, a2 } = await conflictInLane(w);
      // Resumed with the merge task still in review: the lane's next dev run starts.
      w.director = (_spec, mode) => (mode === 'dev' ? devScenario({ 'src/second.txt': 'second' }) : undefined);
      // workflow.mode parallel (VM-1786): the tasks in review (the merge task, the lane's first task) get test sessions
      // at once; the node takes one run, so the lane's dev run (not paused any more) is refused only for the node's run
      // limit until they are verified.
      w.byMode = { test: 'loop-test' };
      let after = await w.tick();
      for (let i = 0; i < 3 && after.every((r) => r.mode === 'test'); i++) {
        expect(JSON.stringify(w.lastPass)).toContain('capacity.max_runs 1');
        after = await w.tick();
      }
      expect(
        after.map((r) => [r.mode, r.lane_id]),
        JSON.stringify(w.lastPass),
      ).toEqual([['dev', laneId]]);
      expect(w.task(a2).status).toBe('review');
    },
  );

  // Task 478: with the lane paused, the mode choice sees a2 as ready dev work and picks dev, but no stream can start
  // it; the scheduler runs the test session that verifies the merge task (and resumes the lane) instead.
  it(
    'a paused lane does not stall the loop: the merge task in review gets its test session (task 478)',
    { timeout: 180_000 },
    async () => {
      const w = await conflictWorld();
      const { mergeKey, laneId } = await conflictInLane(w);
      // A lane still paused on the merge task in review (e.g. its branch was not merged by the merge run).
      const merge = w.task(mergeKey);
      w.db.repos.lanes.update(laneId, {
        paused: { reason: `merge conflict: ${mergeKey}`, task_id: merge.id, at: new Date().toISOString() },
      });
      w.byMode = { test: 'loop-test' };
      for (let i = 0; i < 3 && w.task(mergeKey).status !== 'done'; i++) await w.tick();
      expect(w.task(mergeKey), JSON.stringify(w.lastPass)).toMatchObject({ status: 'done' });
    },
  );
});
