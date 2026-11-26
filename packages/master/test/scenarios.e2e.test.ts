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

  it(
    'stall: runs without progress → cooldown + blocked item, the scheduler skips the project until the owner answers',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      await world.addTask('Something the agent cannot do');
      world.byMode = { dev: 'happy', test: 'happy', merge: 'happy' };
      for (let i = 0; i < 3; i++) {
        const [run] = await world.tick();
        expect(run, world.diagnose(run)).toMatchObject({ status: 'succeeded', progress: false });
      }
      const [item] = world.inbox('blocked');
      expect(item).toMatchObject({ title: 'Demo: 3 runs without progress', status: 'open' });
      expect(world.db.repos.events.list({ type: 'project.stalled' })).toHaveLength(1);
      expect(await world.tick()).toEqual([]);

      expect((await world.api('POST', `/inbox/${item!.id}/answer`, { option: 'resume' })).status).toBe(200);
      world.byMode.dev = 'loop-dev';
      const [run] = await world.tick();
      expect(run, world.diagnose(run)).toMatchObject({ mode: 'dev', status: 'succeeded', progress: true });
    },
  );

  it(
    'usage limit, policy wait: the run ends limited, the account waits for its reset, nothing starts meanwhile',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      await world.addTask('Add a feature file');
      world.queue = ['usage-limit'];
      const [run] = await world.tick();
      expect(run, world.diagnose(run)).toMatchObject({ status: 'limited' });
      const account = world.db.repos.accounts.getByName('codex-mock')!;
      expect(account.state).toBe('limited');
      const reset = Date.parse(account.limited_until!);
      expect(reset - Date.now()).toBeGreaterThan(80 * 60_000);
      expect(reset - Date.now()).toBeLessThan(100 * 60_000);
      expect(await world.tick()).toEqual([]);
    },
  );

  it(
    'usage limit, policy fallback: the next dev run switches to the fallback provider and does the work',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['codex', 'claude'],
        config: { limits: { on_limit: 'fallback', fallback: { dev: 'claude', test: 'none', merge: 'none' } } },
      });
      const task = await world.addTask('Add a feature file');
      world.queue = ['usage-limit', 'loop-dev'];
      const [limited] = await world.tick();
      expect(limited, world.diagnose(limited)).toMatchObject({ provider: 'codex', status: 'limited' });
      const [fallback] = await world.tick();
      expect(fallback, world.diagnose(fallback)).toMatchObject({
        provider: 'claude',
        mode: 'dev',
        status: 'succeeded',
      });
      expect(world.task(task.key)).toMatchObject({ status: 'review' });
    },
  );

  it(
    'auth invalid: the run fails, the node login turns invalid with an urgent re-login item, nothing else starts',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      await world.addTask('Add a feature file');
      world.queue = ['auth-invalid'];
      const [run] = await world.tick();
      expect(run, world.diagnose(run)).toMatchObject({ status: 'failed' });
      const account = world.db.repos.accounts.getByName('codex-mock')!;
      expect(account.node_states[world.node.node.id]).toMatchObject({ state: 'invalid' });
      const relogin = world.db.repos.inbox.list({ status: 'open' }).filter((i) => i.title.startsWith('Re-login'));
      expect(relogin).toEqual([
        expect.objectContaining({
          title: 'Re-login account codex-mock on node local',
          urgency: 'urgent',
          type: 'blocked',
        }),
      ]);
      expect(await world.tick()).toEqual([]);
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

  it(
    'guard exceeded: a runaway run filing tasks is refused past its guard, stopped, and reported to the owner',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ config: { guards: { run: { dev: { tasks_created: 3 } } } } });
      await world.addTask('Plan the work');
      world.queue = ['loop-runaway'];
      const started = Date.now();
      const [run] = await world.tick();
      expect(run, world.diagnose(run)).toMatchObject({ mode: 'dev', status: 'stopped' });
      expect(run!.reason).toMatch(/guard/);
      // Stopped long before the session's 20 s delay ended.
      expect(Date.now() - started).toBeLessThan(15_000);
      const titles = world.db.repos.tasks.list(world.project.id).map((t) => t.title);
      expect(titles.filter((t) => t.startsWith('Follow-up'))).toEqual(['Follow-up 1', 'Follow-up 2', 'Follow-up 3']);
      const [item] = world.inbox('blocked');
      expect(item?.title).toMatch(/guard/i);
    },
  );
});
