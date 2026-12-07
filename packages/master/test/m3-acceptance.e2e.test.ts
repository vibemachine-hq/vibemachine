// M3 acceptance (docs/ROADMAP.md, task 56), fake-provider variant in the gate: a sample project with 5 tasks reaches
// all `done` unattended — the test only drives scheduler passes (and plays the owner for the gate approval) while the
// platform alternates dev and test runs, verifies tasks, cools down after a stall, waits out a (simulated) usage
// limit, runs a merge run after a forced conflict, and holds a gated action until it is approved. Sessions are the mock
// CLIs running as local processes (scenario world of task 218); the "director" picks each session's scenario from the
// task the run is about to take, like an agent reacting to its task.
import type { InboxItem, Run, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
let owner: ReturnType<typeof setInterval> | undefined;
afterEach(async () => {
  if (owner) clearInterval(owner);
  await world?.close();
  world = undefined;
});

const TASKS = [
  'Add a greeting',
  '[limit] Add a farewell',
  '[stall] Add a help text',
  '[conflict] Change the shared text',
  '[gate] Deploy the release notes',
];

describe('M3 acceptance (task 56)', () => {
  it('a sample project with 5 tasks reaches all done unattended', { timeout: 300_000 }, async () => {
    world = await createWorld({
      files: {
        'README.md': '# Demo\n',
        'src/shared.txt': 'original\n',
        'test.sh': '#!/bin/sh\nfor f in src/*.txt; do [ -s "$f" ] || exit 1; done\n',
      },
      config: { stall: { limit: 3, cooldown_minutes: 1 } },
    });
    const w = world;
    for (const title of TASKS) await w.addTask(title);

    let limited = false;
    let conflicted = false;
    const stalled = () => w.db.repos.events.list({ type: 'project.stalled' }).length > 0;
    w.director = async (spec, mode) => {
      if (mode === 'merge') return 'loop-merge';
      if (mode === 'test') return 'loop-test';
      // What `vibem next` will answer this run (asked with its own run token).
      const next = (await w.api<{ task: Task | null }>('GET', '/projects/demo/tasks/next', undefined, w.runToken(spec)))
        .body.task;
      const title = next?.title ?? '';
      if (title.startsWith('[limit]') && !limited) {
        limited = true;
        // The plan window runs out mid-run and resets in a few seconds.
        const resetsAt = new Date(Date.now() + 4000).toISOString();
        return JSON.stringify({ steps: ['Starting.', { limit: { window: 'five_hour', resets_at: resetsAt } }] });
      }
      // The agent gets nowhere with this task until the project stalled (and cooled down).
      if (title.startsWith('[stall]') && !stalled()) return 'happy';
      if (title.startsWith('[conflict]')) {
        if (!conflicted) {
          conflicted = true;
          // The owner changes the same line on main while the run works.
          w.pushRemote('main', { 'src/shared.txt': 'from the owner\n' }, 'owner: shared text');
        }
        return 'loop-dev-shared';
      }
      if (title.startsWith('[gate]')) return 'loop-gated';
      return 'loop-dev';
    };
    // The owner approves gated actions when asked.
    const approvals: InboxItem[] = [];
    owner = setInterval(() => {
      for (const item of w.db.repos.inbox.list({ status: 'open', type: 'approval' })) {
        if (approvals.some((a) => a.id === item.id)) continue;
        approvals.push(item);
        void w.api('POST', `/inbox/${item.id}/answer`, { option: 'approve', text: 'go' });
      }
    }, 200);

    const runs: Run[] = [];
    const deadline = Date.now() + 240_000;
    const allDone = () => {
      const tasks = w.db.repos.tasks.list(w.project.id);
      return tasks.length >= TASKS.length && tasks.every((t) => t.status === 'done');
    };
    while (!allDone()) {
      if (Date.now() > deadline) {
        const state = w.db.repos.tasks.list(w.project.id).map((t) => `${t.key} ${t.status} ${t.title}`);
        throw new Error(`not done in time:\n${state.join('\n')}\nruns: ${runs.map((r) => `${r.mode}:${r.status}`)}`);
      }
      const started = await w.tick();
      runs.push(...started);
      for (const r of started) {
        // Every run ends as the platform expects: only the simulated limit is not a success.
        expect(['succeeded', 'limited'], w.diagnose(r)).toContain(r.status);
      }
      if (started.length === 0) await new Promise((r) => setTimeout(r, 1000));
    }

    const tasks = w.db.repos.tasks.list(w.project.id);
    // The 5 tasks plus the merge task of the forced conflict, all done.
    expect(tasks.map((t) => t.status)).toEqual(tasks.map(() => 'done'));
    expect(tasks.filter((t) => t.type === 'merge')).toHaveLength(1);
    const modes = new Set(runs.map((r) => r.mode));
    expect([...modes].sort()).toEqual(['dev', 'merge', 'test']);
    // Dev/test alternation: every task was verified by a test run (no task went done without one).
    expect(runs.filter((r) => r.mode === 'test' && r.status === 'succeeded').length).toBeGreaterThanOrEqual(5);
    // Simulated limit: one limited run, the account waited for the reset.
    expect(runs.filter((r) => r.status === 'limited')).toHaveLength(1);
    // Stall cooldown: one stall with its blocked item.
    expect(w.db.repos.events.list({ type: 'project.stalled' })).toHaveLength(1);
    expect(w.inbox('blocked').some((i) => i.title === 'Demo: 3 runs without progress')).toBe(true);
    // The merge run resolved the conflict on main.
    expect(w.show('main', 'src/shared.txt')).toBe('from the agent\nfrom the owner');
    // The gated action waited for the approval and happened after it.
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      gate: 'publish',
      title: expect.stringMatching(/^Deploy DEM-\d+ to production$/),
    });
    expect(w.show('main', 'deploy.log')).toMatch(/^deployed DEM-\d+$/);
    // Every dev run's work reached main.
    expect(w.ls('main').filter((f) => f.startsWith('src/feature-')).length).toBeGreaterThanOrEqual(4);
  });
});
