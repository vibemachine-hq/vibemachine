// Pre-merge gate (VM-1696, scenario of VM-1707) on the real platform — master, in-process node, mock Claude CLI as
// local processes, a real git server: a dev run whose branch touches a shared area and breaks the project's test (one
// its own targeted checks never ran) is held before the merge; the scheduler's next run is a test run that is offered
// the gate, checks the branch merged onto main and reports it failed; nothing reaches main and the task goes back to
// dev with the failing test. A branch outside the shared areas merges as before.
import type { Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

/** The gate run: read the offered gate, merge its branch onto its base in a scratch branch, run test.sh, report. */
const GATE_RUN = JSON.stringify({
  turns: [
    {
      steps: [
        { shell: 'vibem next --json > "$HOME/next.json"' },
        {
          shell:
            'node -e \'const g = JSON.parse(require("fs").readFileSync(process.env.HOME + "/next.json", "utf8")).pre_gates[0]; ' +
            'const r = g.repos[0]; console.log([g.hold, r.branch, r.base].join(" "))\' > "$HOME/gate" && ' +
            'set -- $(cat "$HOME/gate") && git fetch --quiet origin "$2" "$3" && ' +
            'git checkout --quiet -B vibem-gate "origin/$3" && git merge --quiet --no-edit "origin/$2" && ' +
            'if sh test.sh; then vibem task pre-gate "$1" passed --passed 1 --failed 0; ' +
            'else vibem task pre-gate "$1" failed --passed 0 --failed 1 --failure "test.sh :: every src/*.txt must be non-empty"; fi',
        },
        { vibem: 'summary "Checked the pre-merge gate."' },
        'Checked the pre-merge gate.',
      ],
    },
  ],
});

describe('pre-merge gate (VM-1696)', () => {
  it(
    'a branch touching a shared area that breaks a test is held, checked by a test run and sent back unmerged',
    { timeout: 150_000 },
    async () => {
      world = await createWorld({
        config: { merge: { pre_gate: { shared_paths: ['src/'], commands: ['sh test.sh'] } } },
      });
      const w = world;
      const task = await w.addTask('Add a feature file');
      w.queue.push('loop-dev-broken', GATE_RUN);

      const [dev] = await w.tick();
      expect(dev, w.diagnose(dev)).toMatchObject({ mode: 'dev' });
      const ended = await w.waitEnded(dev!.id, 60_000);
      expect(ended, w.diagnose(ended)).toMatchObject({ status: 'succeeded' });
      // Held: no merge reached main, a gate hold task waits and the review task waits for it.
      let hold: Task | undefined;
      await expect
        .poll(
          () =>
            (hold = w.db.repos.tasks
              .list(w.project.id)
              .find((t) => t.labels.includes('pre-gate') && t.status === 'backlog')),
          { timeout: 15_000 },
        )
        .toBeDefined();
      expect(w.provider.merges).toEqual([]);
      expect(w.ls('main').filter((f) => f.startsWith('src/'))).toEqual([]);
      expect(hold!.description).toContain('- shared area src/ (1 file)');
      expect(w.task(task.key)).toMatchObject({ status: 'review', depends_on: [hold!.id] });

      // The next run is a test run for the gate; it reports the failure.
      const [test] = await w.tick();
      expect(test?.mode, JSON.stringify(w.lastPass)).toBe('test');
      const checked = await w.waitEnded(test!.id, 60_000);
      expect(checked, w.diagnose(checked)).toMatchObject({ status: 'succeeded' });
      expect(w.db.repos.tasks.get(hold!.id)?.status).toBe('cancelled');
      const back = w.task(task.key);
      expect(back.status).toBe('ready');
      expect(back.handoff).toContain('pre-merge gate of run');
      expect(back.handoff).toContain('- test.sh: every src/*.txt must be non-empty');
      expect(w.provider.merges).toEqual([]);
      expect(w.ls('main').filter((f) => f.startsWith('src/'))).toEqual([]);
      const ev = w.db.repos.events.list({ type: 'run.pre_gate' });
      expect(ev.map((e) => e.data?.result)).toEqual(['failed']);
    },
  );

  it('a branch outside the shared areas merges without a gate', { timeout: 120_000 }, async () => {
    world = await createWorld({
      config: { merge: { pre_gate: { shared_paths: ['lib/'], commands: ['sh test.sh'] } } },
    });
    const w = world;
    const task = await w.addTask('Add a feature file');
    w.queue.push('loop-dev');
    const [dev] = await w.tick();
    const ended = await w.waitEnded(dev!.id, 60_000);
    expect(ended, w.diagnose(ended)).toMatchObject({ status: 'succeeded' });
    await expect.poll(() => w.provider.merges.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(w.ls('main').filter((f) => f.startsWith('src/feature-'))).toHaveLength(1);
    expect(w.db.repos.tasks.list(w.project.id).some((t) => t.labels.includes('pre-gate'))).toBe(false);
    expect(w.task(task.key).status).toBe('review');
  });
});
