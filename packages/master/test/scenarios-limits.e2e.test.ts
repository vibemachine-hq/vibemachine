// Loop scenarios (task 218, split from scenarios.e2e for the per-file time budget, VM-1932): runs that stall, hit a
// usage limit, lose their login or run away; the real platform with the mock CLIs as local processes (no Docker).
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('loop scenarios: stalls, limits and guards (task 218)', () => {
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
});
