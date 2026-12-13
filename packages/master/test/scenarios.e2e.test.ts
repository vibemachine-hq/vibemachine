// Scenario library for loop acceptance (SPEC §17.31, task 218): every scenario runs the real platform — master,
// in-process node, workspaces, transcripts, after-run work, the scheduler — with the mock claude/codex CLIs really
// executing their tool calls (files, git commits, `vibem …`) as local processes (no Docker, no subscription), and
// asserts the platform outcome: task states, inbox items, run statuses, merged commits.
import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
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
          type: 'health',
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

  it(
    'guard exceeded: a runaway run filing tasks is refused past its guard; a loop of refusals stops it (VM-1309)',
    { timeout: 120_000 },
    async () => {
      // Refused creating calls alone never stop a run (VM-1309); this one opts into the loop stop.
      world = await createWorld({
        config: { guards: { run: { dev: { tasks_created: 3 } }, stop_after_refusals: 3 } },
      });
      await world.addTask('Plan the work');
      world.queue = ['loop-runaway'];
      const [run] = await world.tick();
      // VM-1656: the guard stops the run through its node (which pushes what was committed). This scripted session
      // takes no live input, so there is no soft-stop window: it is stopped at once, with the guard's reason.
      expect(run, world.diagnose(run)).toMatchObject({
        mode: 'dev',
        status: 'stopped',
        reason: '3 refused calls in a row past the tasks_created guard (limit 3, guards.stop_after_refusals)',
      });
      expect(world.db.repos.runs.get(run!.id)?.stamps.soft_stop).toBeUndefined();
      // Stopped by the guard itself, not ended by the session (load-independent, VM-1173: a wall-clock bound failed
      // under CPU load): one end, at the 3rd refused task in a row (the 6th).
      expect(world.db.repos.events.list({ type: 'run.ended', run_id: run!.id })).toHaveLength(1);
      const titles = world.db.repos.tasks.list(world.project.id).map((t) => t.title);
      expect(titles.filter((t) => t.startsWith('Follow-up'))).toEqual(['Follow-up 1', 'Follow-up 2', 'Follow-up 3']);
      const [item] = world.inbox('health');
      expect(item?.title).toMatch(/3 refused tasks_created calls in a row/);
    },
  );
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
      const summary = world.db.repos.memory
        .list(world.project.id, { kind: 'run_summary', current_only: true })
        .find((m) => m.tags.includes(`run:${test!.id.toLowerCase()}`));
      expect(summary?.body).toContain('Ended: vibem next has no task');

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
