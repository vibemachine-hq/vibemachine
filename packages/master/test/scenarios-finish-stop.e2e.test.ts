// "Finish and stop" (VM-1713) on the real platform — master, in-process node, mock Claude CLI as local processes: a
// dev run with three ready tasks is asked to finish and stop during task 1; it finishes task 1 (review), is refused
// task 2, ends succeeded "finished on request", its branch merges and tasks 2–3 stay ready.
import type { Run, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 };

const KEY = 'node -p \'JSON.parse(require("fs").readFileSync(0, "utf8")).task.key\'';

/**
 * Task 1: start it, wait until the owner's request is stamped on the run, finish it (commit, review), then ask for the
 * next task like a run would: the 409 is kept in `$HOME/.vibem-next` and the session ends.
 */
const FINISH_ONE = JSON.stringify({
  turns: [
    {
      steps: [
        { shell: `vibem next --json | ${KEY} > "$HOME/.vibem-task" && vibem task start "$(cat "$HOME/.vibem-task")"` },
        {
          shell:
            'for i in $(seq 1 200); do vibem run show "$VIBEM_RUN_ID" --json | grep -q finish_request && break; sleep 0.1; done',
        },
        { write: { path: 'src/one.txt', content: 'task one\n' } },
        { commit: 'feat: task one' },
        { shell: 'vibem task review "$(cat "$HOME/.vibem-task")" -m "Task one in src/one.txt."' },
        {
          shell:
            'if vibem next --json > "$HOME/.vibem-next" 2>&1; then vibem task start "$(' +
            KEY +
            ' < "$HOME/.vibem-next")"; fi; true',
        },
        'Finished the current task; stopping as asked.',
      ],
    },
  ],
});

describe('Finish and stop (VM-1713)', () => {
  it(
    'a dev run asked during task 1 finishes it, takes no task 2, ends "finished on request"; tasks 2–3 stay ready',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE, test: CLAUDE } } });
      const w = world;
      const one = await w.addTask('Task one');
      const two = await w.addTask('Task two');
      const three = await w.addTask('Task three');
      w.queue.push(FINISH_ONE);
      const ticking = w.tick();
      // The owner asks once the run works on task 1.
      let run: Run | undefined;
      await expect
        .poll(
          () => {
            run = (w.db.repos.runs.list({ status: 'running' }) as Run[]).find((r) => r.task_ids.includes(one.id));
            return Boolean(run) && (w.db.repos.tasks.get(one.id) as Task).status === 'in_progress';
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      const asked = await w.api<Run>('POST', `/runs/${run!.id}/stop`, { finish: true });
      expect(asked.status).toBe(200);
      expect(asked.body.stamps.finish_request).toMatchObject({ actor: 'owner', task_key: one.key });

      const [ended] = await ticking;
      expect(ended, w.diagnose(ended)).toMatchObject({ status: 'succeeded', reason: 'finished on request' });
      expect(ended!.task_ids).toEqual([one.id]);
      expect((w.db.repos.tasks.get(one.id) as Task).status).toBe('review');
      expect((w.db.repos.tasks.get(two.id) as Task).status).toBe('ready');
      expect((w.db.repos.tasks.get(three.id) as Task).status).toBe('ready');
      const steer = w.db.repos.events.list({ type: 'run.steer' }).find((e) => e.run_id === run!.id);
      expect(steer?.summary).toMatch(new RegExp(`finishing ${one.key}, stops after this task \\(requested by owner`));
      // The branch merges as usual.
      await expect.poll(() => w.show('main', 'src/one.txt'), { timeout: 15_000 }).toContain('task one');
    },
  );
});
