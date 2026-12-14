// Scenario library for loop acceptance (SPEC §17.31, task 218): every scenario runs the real platform — master,
// in-process node, workspaces, transcripts, after-run work, the scheduler — with the mock claude/codex CLIs really
// executing their tool calls (files, git commits, `vibem …`) as local processes (no Docker, no subscription), and
// asserts the platform outcome: task states, inbox items, run statuses, merged commits.
// Limits, stalls and guards: scenarios-limits.e2e; batching, the test loop and design work: scenarios-batching.e2e
// (split for the per-file time budget, VM-1932).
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
    await expect.poll(() => world!.provider.merges.length, { timeout: 15_000 }).toBe(1);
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

  it(
    'merge conflict: the post-run merge conflicts → a merge task; the merge run resolves it and main gets both sides',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        files: { 'README.md': '# Demo\n', 'src/shared.txt': 'original\n', 'test.sh': 'exit 0\n' },
      });
      const task = await world.addTask('Change the shared text');
      world.queue = ['loop-dev-shared', 'loop-merge'];
      // The owner changes the same line on main while the dev run works.
      world.onSessionStart = () => {
        world!.onSessionStart = undefined;
        world!.pushRemote('main', { 'src/shared.txt': 'from the owner\n' }, 'owner: shared text');
      };
      const [dev] = await world.tick();
      expect(dev, world.diagnose(dev)).toMatchObject({ mode: 'dev', status: 'succeeded' });
      expect(world.task(task.key)).toMatchObject({ status: 'review' });
      const merge = await expect
        .poll(() => world!.db.repos.tasks.list(world!.project.id).find((t) => t.type === 'merge'))
        .toBeDefined()
        .then(() => world!.db.repos.tasks.list(world!.project.id).find((t) => t.type === 'merge')!);
      expect(merge).toMatchObject({ title: `Merge vibem/run-${dev!.id} into main (workspace)`, priority: 0 });
      expect(world.show('main', 'src/shared.txt')).toBe('from the owner');
      expect(world.ls(`vibem/run-${dev!.id}`)).toContain('src/shared.txt');

      const [run] = await world.tick();
      expect(run, world.diagnose(run)).toMatchObject({ mode: 'merge', status: 'succeeded' });
      expect(world.task(merge.key), world.diagnose(run)).toMatchObject({ status: 'review' });
      expect(world.show('main', 'src/shared.txt')).toBe('from the agent\nfrom the owner');
      // The conflicting run branch is gone once main contains it (task 300).
      await expect.poll(() => world!.ls(`vibem/run-${dev!.id}`)).toEqual([]);
      // Test runs verify the merge task and the original task like any task in review (task 56).
      world.byMode.test = 'loop-test';
      const verified = [...(await world.tick()), ...(await world.tick())];
      expect(verified.map((r) => r.mode)).toEqual(['test', 'test']);
      expect(world.task(merge.key)).toMatchObject({ status: 'done' });
      expect(world.task(task.key)).toMatchObject({ status: 'done' });
    },
  );

  it('gated deploy waits for owner approval before its action reaches main', { timeout: 60_000 }, async () => {
    world = await createWorld();
    const task = await world.addTask('Deploy the release notes');
    world.byMode.dev = 'loop-gated';

    const started = world.tick();
    // Start, clone and the mock CLI's first steps come before the request: far over expect.poll's 1 s default on a
    // loaded runner (VM-1553).
    await expect.poll(() => world!.inbox('approval'), { timeout: 30_000 }).toHaveLength(1);
    const [approval] = world.inbox('approval');
    expect(approval).toMatchObject({
      gate: 'publish',
      title: expect.stringMatching(/^Deploy DEM-\d+ to production$/),
    });
    // The scenario waits at approve-request; the deploy action has not created or merged deploy.log yet.
    expect(world.show('main', 'deploy.log')).toBeNull();

    expect((await world.api('POST', `/inbox/${approval!.id}/answer`, { option: 'approve', text: 'go' })).status).toBe(
      200,
    );
    const [run] = await started;
    expect(run, world.diagnose(run)).toMatchObject({ mode: 'dev', status: 'succeeded' });
    expect(world.task(task.key)).toMatchObject({ status: 'review' });
    // The master merges the run branch into main after the run has ended, not before tick() returns (VM-1553).
    await expect.poll(() => world!.provider.merges.length, { timeout: 15_000 }).toBe(1);
    expect(world.show('main', 'deploy.log')).toBe(`deployed ${task.key}`);
  });
});
