// Scenario library for loop acceptance (SPEC §17.31, task 218): every scenario runs the real platform — master,
// in-process node, workspaces, transcripts, after-run work, the scheduler — with the mock claude/codex CLIs really
// executing their tool calls (files, git commits, `vibem …`) as local processes (no Docker, no subscription), and
// asserts the platform outcome: task states, inbox items, run statuses, merged commits.
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('loop scenarios (task 218)', () => {
  it('happy dev → test verifies: the task ends done, the work is merged into main', { timeout: 120_000 }, async () => {
    world = await createWorld();
    const task = await world.addTask('Add a feature file');
    world.byMode = { dev: 'loop-dev', test: 'loop-test' };

    const [dev] = await world.tick();
    expect(dev, world.diagnose(dev)).toMatchObject({ mode: 'dev', status: 'succeeded' });
    expect(dev!.commits).toHaveLength(1);
    expect(world.task(task.key)).toMatchObject({ status: 'review' });
    // Merged into main on the remote by the master (fast-forward) and the run branch deleted.
    await expect.poll(() => world!.provider.merges.length).toBe(1);
    expect(world.ls('main').filter((f) => f.startsWith('src/feature-'))).toHaveLength(1);
    expect(world.ls(`vibem/run-${dev!.id}`)).toEqual([]);

    const [test] = await world.tick();
    expect(test, world.diagnose(test)).toMatchObject({ mode: 'test', status: 'succeeded' });
    expect(world.task(task.key)).toMatchObject({ status: 'done' });
  });

  it(
    'test rejects a broken implementation → the task goes back to dev with the note, the next attempt passes',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      const task = await world.addTask('Add a feature file');
      world.queue = ['loop-dev-broken', 'loop-test', 'loop-dev', 'loop-test'];

      const [dev] = await world.tick();
      expect(dev, world.diagnose(dev)).toMatchObject({ mode: 'dev', status: 'succeeded' });
      const [test] = await world.tick();
      expect(test, world.diagnose(test)).toMatchObject({ mode: 'test', status: 'succeeded' });
      const rejected = world.task(task.key);
      expect(rejected).toMatchObject({ status: 'ready', attempts: 1 });
      const detail = await world.api<{ handoff?: { body: string } | null }>('GET', `/tasks/${task.key}`);
      expect(JSON.stringify(detail.body)).toContain('test.sh fails');

      const [again] = await world.tick();
      expect(again, world.diagnose(again)).toMatchObject({ mode: 'dev', status: 'succeeded' });
      const [verify] = await world.tick();
      expect(verify, world.diagnose(verify)).toMatchObject({ mode: 'test', status: 'succeeded' });
      expect(world.task(task.key)).toMatchObject({ status: 'done' });
    },
  );
});
