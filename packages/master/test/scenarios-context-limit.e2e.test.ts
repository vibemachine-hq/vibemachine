// Context thresholds (VM-1679) on the real platform — master, in-process node, mock Claude CLI as local processes: a
// dev run whose context passes the warning is told to hand over and end, ends succeeded "context limit", and the
// scheduler's next dev run continues the same task from the handoff.
import type { Run, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 };

/**
 * Turn 1: start the task, commit, pass the warning (haiku's 200k window: 80 % = 160k; critical at 95 % = 190k), wait
 * for the steer, hand over and end.
 */
const PAST_WARN = JSON.stringify({
  turns: [
    {
      steps: [
        {
          shell:
            'vibem next --json | node -p \'JSON.parse(require("fs").readFileSync(0, "utf8")).task.key\' > "$HOME/.vibem-task" && vibem task start "$(cat "$HOME/.vibem-task")"',
        },
        { write: { path: 'src/part-1.txt', content: 'first half\n' } },
        { commit: 'feat: first half' },
        { context: 170_000 },
        { delay: 2_000 },
        { vibem: 'handoff "$(cat "$HOME/.vibem-task")" "First half in src/part-1.txt; the second half is left."' },
        'Context limit reached: first half committed, handed over.',
      ],
    },
  ],
});

/** The fresh run: its next task is the handed-over one; it finishes it and sends it to review. */
const CONTINUE = JSON.stringify({
  turns: [
    {
      steps: [
        {
          shell:
            'vibem next --json | node -p \'JSON.parse(require("fs").readFileSync(0, "utf8")).task.key\' > "$HOME/.vibem-task" && vibem task start "$(cat "$HOME/.vibem-task")"',
        },
        { write: { path: 'src/part-2.txt', content: 'second half\n' } },
        { commit: 'feat: second half' },
        { shell: 'vibem task review "$(cat "$HOME/.vibem-task")" -m "Both halves in src/."' },
        'Finished the task from the handoff.',
      ],
    },
  ],
});

describe('context thresholds (VM-1679)', () => {
  it(
    'a dev run past the warning ends succeeded "context limit"; a fresh run continues the task from the handoff',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE, test: CLAUDE } } });
      const w = world;
      const task = await w.addTask('A task too big for one context');
      w.queue.push(PAST_WARN, CONTINUE);
      const [first] = await w.tick();
      expect(first?.mode, JSON.stringify(w.lastPass)).toBe('dev');
      const ended = await w.waitEnded(first!.id, 60_000);
      expect(ended, w.diagnose(ended)).toMatchObject({ status: 'succeeded', reason: 'context limit' });
      expect(ended.stamps.context_warn).toMatchObject({ threshold: 160_000, window: 200_000 });
      expect(ended.stamps.soft_stop).toBeUndefined();
      const steer = w.db.repos.events.list({ type: 'run.steer' }).find((e) => e.run_id === first!.id);
      expect(steer?.summary).toMatch(/context ~\d+ of 200000 tokens ≥ 160000; asked to hand over and end/);
      const handed = w.db.repos.tasks.get(task.id) as Task;
      expect(handed.handoff).toContain('the second half is left');

      // The scheduler starts a fresh dev run; it continues the same task from the handoff.
      let next: Run[] = [];
      await expect
        .poll(async () => (next = await w.tick()).length, { timeout: 20_000 })
        .toBeGreaterThan(0)
        .catch(() => {
          throw new Error(`no fresh run: ${JSON.stringify(w.lastPass)}`);
        });
      expect(next[0]!.mode).toBe('dev');
      const second = await w.waitEnded(next[0]!.id, 60_000);
      expect(second, w.diagnose(second)).toMatchObject({ status: 'succeeded' });
      expect(second.reason).not.toBe('context limit');
      expect(second.task_ids).toContain(task.id);
      expect((w.db.repos.tasks.get(task.id) as Task).status).toBe('review');
    },
  );
});
