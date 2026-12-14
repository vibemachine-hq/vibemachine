// Loop scenarios (task 218, split from scenarios.e2e for the per-file time budget, VM-1932): batching small tasks
// (task 532), the test loop (VM-511) and design work (VM-521); the real platform with the mock CLIs as local processes.
import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('loop scenarios: batching, test loop, design (task 218)', () => {
  it(
    'batching (task 532): 9 small tasks with a dependency chain finish in one dev run and one test run',
    { timeout: 180_000 },
    async () => {
      world = await createWorld();
      world.byMode = { dev: 'loop-dev-batch', test: 'loop-test-batch' };
      // Like the owner's csv2json backlog: a chain (2 → 1, 3 → 2, 4/5 → 3) plus independent tasks.
      const keys: string[] = [];
      for (let i = 1; i <= 9; i++) {
        const dep = i === 2 ? keys[0] : i === 3 ? keys[1] : i === 4 || i === 5 ? keys[2] : undefined;
        keys.push((await world.addTask(`Small task ${i}`, dep ? { depends_on: [dep] } : {})).key);
      }

      const runs: Run[] = [];
      for (let i = 0; i < 6; i++) {
        const started = await world.tick();
        if (started.length === 0) break;
        // One work run per project at a time: never a second test run beside the first.
        expect(started).toHaveLength(1);
        expect(started[0], world.diagnose(started[0])).toMatchObject({ status: 'succeeded' });
        runs.push(started[0]!);
      }
      const modes = runs.map((r) => r.mode);
      expect(modes.filter((m) => m === 'dev').length).toBeLessThanOrEqual(2);
      expect(modes.filter((m) => m === 'test').length).toBeLessThanOrEqual(2);
      expect(modes).toEqual(['dev', 'test']);
      for (const key of keys) expect(world.task(key), key).toMatchObject({ status: 'done' });
      // Tasks per run (shown in the run list): every task by the dev run, every task by the test run.
      const [dev, test] = runs.map((r) => world!.db.repos.runs.get(r.id)!);
      expect(dev!.task_ids).toHaveLength(9);
      expect(test!.task_ids).toHaveLength(9);
      // The test run's prompt carried the whole review queue, not only its first task.
      const ctx = world.db.repos.events
        .list({ type: 'run.context' })
        .find((e) => e.run_id === test!.id && !(e.data as { worktree?: boolean }).worktree);
      const sections = (ctx!.data as { sections: { name: string; ids: string[] }[] }).sections;
      const listed = sections.filter((x) => x.name === 'task' || x.name === 'queue').flatMap((x) => x.ids);
      expect(listed.sort()).toEqual([...keys].sort());
    },
  );
  it(
    'test loop (task VM-511): a test run that ends after one task is nudged once and verifies the whole queue',
    { timeout: 180_000 },
    async () => {
      world = await createWorld();
      world.byMode = { dev: 'loop-dev-batch', test: 'loop-test-early-end' };
      const keys: string[] = [];
      for (let i = 1; i <= 4; i++) keys.push((await world.addTask(`Queued task ${i}`)).key);

      const [dev] = await world.tick();
      expect(dev, world.diagnose(dev)).toMatchObject({ mode: 'dev', status: 'succeeded' });
      for (const key of keys) expect(world.task(key), key).toMatchObject({ status: 'review' });

      const [test] = await world.tick();
      expect(test, world.diagnose(test)).toMatchObject({ mode: 'test', status: 'succeeded' });
      // One session verified every queued task (not only the first), after exactly one nudge.
      for (const key of keys) expect(world.task(key), key).toMatchObject({ status: 'done' });
      const nudges = world.db.repos.events.list({ type: 'run.continue_nudge', run_id: test!.id });
      expect(nudges).toHaveLength(1);
      expect(nudges[0]!.data).toMatchObject({ waiting: 3, settled: 1 });
      // The test run's summary lives on the run (VM-1925).
      expect(world.db.repos.runs.summary(test!.id)).toContain('Ended: vibem next has no task');

      // Run stats: tasks verified per test run.
      const stats = await world.api<{ groups: { key: Record<string, string>; test_tasks?: object }[] }>(
        'GET',
        '/runs/stats?group_by=mode',
      );
      expect(stats.body.groups.find((g) => g.key.mode === 'test')?.test_tasks).toEqual({ runs: 1, tasks: 4 });
    },
  );
  it(
    'design work (task VM-521, VM-1839): a dev run takes a ready design task; its proposal is merged, the task goes to design review',
    { timeout: 180_000 },
    async () => {
      world = await createWorld();
      world.byMode = { dev: 'design-run', test: 'happy' };
      const task = await world.addTask('Registry usage page', { type: 'design' });

      const [design] = await world.tick();
      expect(design, world.diagnose(design)).toMatchObject({ mode: 'dev', status: 'succeeded' });
      expect(world.task(task.key)).toMatchObject({ status: 'review' });
      await expect.poll(() => world!.provider.merges.length, { timeout: 15_000 }).toBe(1);
      expect(world.ls('main')).toEqual(
        expect.arrayContaining([
          `docs/design/proposals/${task.key}/index.html`,
          `docs/design/proposals/${task.key}/README.md`,
        ]),
      );
      // One dev run did it, and the design waits for its reviewer, not for a test run.
      expect(world.db.repos.runs.list({ project_id: world.project.id }).map((r) => r.mode)).toEqual(['dev']);
      expect(world.db.repos.inbox.list({ project_id: world.project.id })).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'approval', gate: 'design' })]),
      );

      // A design run that also changed product code is refused by the path guard: nothing merged.
      // The owner approved the first design (VM-218 will do that from the inbox): no test run competes for the node.
      world.db.repos.tasks.update(task.id, { status: 'done' } as never);
      world.byMode.dev = 'design-run-code';
      const other = await world.addTask('Settings page', { type: 'design' });
      const [refused] = await world.tick();
      expect(refused, world.diagnose(refused)).toMatchObject({ mode: 'dev', status: 'failed' });
      expect(refused!.reason).toMatch(
        /^dev run of design work refused: it may only change docs\/design\/\*\*; it changed workspace:src\/page.txt/,
      );
      expect(world.provider.merges).toHaveLength(1);
      expect(world.ls('main')).not.toContain('src/page.txt');
      expect(world.task(other.key).status).not.toBe('done');
    },
  );
});
