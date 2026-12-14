// Scenario library part 2 (SPEC §17.31, task 315): takeover and controller chat on the real platform — master,
// in-process node, mock Claude CLI as local processes (no Docker, no subscription). Steer is covered by
// run-control.e2e.test.ts (task 316). The controller acts through the `vibem` CLI with its session token
// (`controller:<project>`), the same API and scope checks the built-in vibem MCP server uses.
import { editedMessageOf, type Run, type Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', max_run_minutes: 2 };
/** The cheap cell of the model table (VM-1675) the scenarios' claude runs use. */
const HAIKU = { claude: { model: 'claude-haiku-5-5', effort: 'low' } };

async function status(w: World, id: string, wanted: string[]): Promise<Run> {
  const end = Date.now() + 30_000;
  let run = w.db.repos.runs.get(id) as Run | undefined;
  while (run && !wanted.includes(run.status)) {
    run = await w.waitForRunStateChange(id, run.status, end - Date.now());
  }
  if (!run) throw new Error(`run ${id} is missing`);
  return run;
}

/** Polls an async condition (world's `until` is synchronous). */
async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Text events of a run's transcript (normalised). */
async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

describe('M5 scenarios (task 315)', () => {
  it(
    'takeover: the agent stops but its session stays, the loop pauses, the owner talks to the session, release merges and frees the loop',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: { modes: { dev: CLAUDE, test: CLAUDE }, models: { dev: HAIKU, test: HAIKU } },
      });
      const w = world;
      await w.addTask('Something the owner wants to steer by hand');
      // The same scenario for the start and the resumed session (a resume is a new CLI process).
      w.byMode.dev = JSON.stringify({
        turns: [
          {
            steps: [
              { write: { path: 'src/agent.txt', content: 'agent part\n' } },
              { commit: 'feat: agent part' },
              'Agent part committed, continuing.',
              { delay: 20_000 },
              'Still working.',
            ],
          },
          {
            match: 'other approach',
            steps: [
              { write: { path: 'src/owner.txt', content: '{{prompt}}\n' } },
              { commit: 'feat: the owner approach' },
              'Done it your way.',
            ],
          },
        ],
      });
      const started = await w.api<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const id = started.body.id;
      await status(w, id, ['running']);
      // The first commit is on the worktree before the takeover.
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Agent part committed')),
        30_000,
        'turn 1',
      );

      const taken = await w.api<Run>('POST', `/runs/${id}/takeover`);
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
      const idle = await status(w, id, ['idle']);
      expect(idle, w.diagnose(idle)).toMatchObject({ takeover: true, ended_at: null });
      // The loop starts nothing in the project while it is taken over.
      await w.addTask('Second task');
      expect(await w.tick()).toEqual([]);

      const said = await w.api<Run>('POST', `/runs/${id}/input`, { text: 'Use the other approach' });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Done it your way')),
        30_000,
        'answer',
      ).catch(async (e) => {
        throw new Error(`${e}\n${(await texts(w, id)).join('\n')}\n${w.diagnose(w.db.repos.runs.get(id) as Run)}`);
      });
      await status(w, id, ['running', 'idle']);

      const released = await w.api<Run>('POST', `/runs/${id}/release`);
      expect(released.status, JSON.stringify(released.body)).toBe(200);
      const ended = await w.waitEnded(id);
      expect(ended.reason, w.diagnose(ended)).toContain('released by owner');
      expect(ended.commits.map((c) => c.message).sort()).toEqual(['feat: agent part', 'feat: the owner approach']);
      await expect
        .poll(() => w.ls('main'), { timeout: 15_000 })
        .toEqual(expect.arrayContaining(['src/agent.txt', 'src/owner.txt']));
      expect(w.show('main', 'src/owner.txt')).toContain('Use the other approach');
      expect(w.db.repos.events.list({ type: 'run.takeover' })).toHaveLength(1);
      expect(w.db.repos.events.list({ type: 'run.released' })).toHaveLength(1);

      // Released: the loop works on the project again.
      w.byMode = { dev: 'happy', test: 'happy', merge: 'happy' };
      const next = await w.tick();
      expect(next.map((r) => r.mode)).toEqual(['dev']);
    },
  );

  it(
    "controller chat: the owner's message makes the controller create a task and change config in its project — and nothing in another",
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE }, models: { dev: HAIKU } } });
      const w = world;
      w.db.repos.projects.create({ slug: 'other', name: 'Other' });
      w.queue = [
        JSON.stringify({
          turns: [
            {
              steps: [
                {
                  shell:
                    'vibem task add "Login page" -d "Asked for in the controller chat" --acc "a user can sign in" --priority 1',
                },
                { shell: 'vibem config set models.dev.claude.effort medium' },
                { shell: 'vibem task add "Sneaky" -p other 2>&1 || echo "other project: refused"' },
                'Created the task and raised the dev effort.',
              ],
            },
          ],
        }),
      ];
      const said = await w.api<Run>('POST', '/projects/demo/controller', { text: 'Plan the login page, please.' });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      const id = said.body.id;
      expect(said.body).toMatchObject({ mode: 'controller' });
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Created the task')),
        30_000,
        'controller answer',
      );

      const tasks = await w.api<{ items: Task[] }>('GET', '/projects/demo/tasks');
      const login = tasks.body.items.find((t) => t.title === 'Login page');
      expect(login, w.diagnose(w.db.repos.runs.get(id) as Run)).toMatchObject({
        acceptance: ['a user can sign in'],
        priority: 1,
      });
      expect(login!.source).not.toBe('owner');
      const cfg = await w.api<{ data: { models?: { dev?: { claude?: { effort?: string } } } } }>(
        'GET',
        '/projects/demo/config',
      );
      expect(cfg.body.data.models?.dev?.claude?.effort).toBe('medium');
      // Scope: the project controller's token cannot touch another project.
      const other = await w.api<{ items: Task[] }>('GET', '/projects/other/tasks');
      expect(other.body.items).toEqual([]);
      // The refusal is in the tool output (raw provider lines): the CLI exited non-zero.
      const raw = JSON.stringify((await w.api('GET', `/runs/${id}/transcript?format=raw&limit=500`)).body);
      expect(raw).toMatch(/error: (forbidden|not_found)/);
      expect(raw).toMatch(/[^"]other project: refused/);

      const stopped = await w.api<Run>('POST', `/runs/${id}/stop`, {});
      expect(stopped.status).toBe(200);
      await w.waitEnded(id);
    },
  );

  it(
    'a message sent mid-turn waits as queued and reaches the session at the end of the turn (task VM-172)',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE }, models: { dev: HAIKU } } });
      const w = world;
      w.queue = [
        JSON.stringify({
          turns: [
            { steps: ['Thinking about it…', { delay: 2500 }, 'First answer done.'] },
            { steps: ['Got: {{prompt}}'] },
          ],
        }),
      ];
      const said = await w.api<Run>('POST', '/projects/demo/controller', { text: 'Start working.' });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      const id = said.body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Thinking about it')), 30_000, 'turn 1');
      // Mid-turn: held on the master, visible as queued.
      const sent = await w.api<Run>('POST', `/runs/${id}/input`, { text: 'Also check the README.' });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const mid = await w.api<{ busy: boolean; items: { text: string; state: string }[] }>('GET', `/runs/${id}/inputs`);
      expect(mid.body.busy).toBe(true);
      expect(mid.body.items.at(-1)).toMatchObject({ text: 'Also check the README.', state: 'queued' });
      // At the turn's end it goes in, and the session's next turn answers it.
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Got: Also check the README.')),
        30_000,
        'turn 2 with the queued message',
      );
      const after = await w.api<{ items: { text: string; state: string }[] }>('GET', `/runs/${id}/inputs`);
      expect(after.body.items.find((i) => i.text === 'Also check the README.')).toMatchObject({ state: 'delivered' });
      const order = (await texts(w, id)).filter((t) => /First answer done|Got: /.test(t));
      expect(order).toEqual(['text: First answer done.', 'text: Got: Also check the README.']);
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );

  it(
    'Stop ends the reply in progress and keeps what it wrote; Edit re-runs the last message (task VM-1415)',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE }, models: { dev: HAIKU } } });
      const w = world;
      w.queue = [
        JSON.stringify({ turns: [{ steps: ['Deploying to prod…', { delay: 60_000 }, 'Deployed to prod.'] }] }),
        // The stopped session resumes in a new CLI process.
        JSON.stringify({ turns: [{ steps: ['Got: {{prompt}}'] }] }),
      ];
      const said = await w.api<Run>('POST', '/projects/demo/controller', { text: 'deploy shop' });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      const id = said.body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Deploying to prod')), 30_000, 'turn 1');
      const busy = await w.api<{ busy: boolean; items: { id: string; text: string; state: string }[] }>(
        'GET',
        `/runs/${id}/inputs`,
      );
      expect(busy.body.busy).toBe(true);
      const last = busy.body.items.at(-1)!;
      expect(last).toMatchObject({ text: 'deploy shop', state: 'delivered' });
      // Stop: the turn ends within seconds, the session is kept (idle) and what it wrote stays.
      const t0 = Date.now();
      const stopped = await w.api<Run>('POST', `/runs/${id}/turn/stop`);
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
      await eventually(
        async () => (await w.api<Run>('GET', `/runs/${id}`)).body.status === 'idle',
        15_000,
        'session idle after the stop',
      );
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect((await texts(w, id)).some((t) => t.includes('Deploying to prod'))).toBe(true);
      expect((await texts(w, id)).some((t) => t.includes('Deployed to prod.'))).toBe(false);
      expect(w.db.repos.events.list({ type: 'run.turn_stopped' })).toHaveLength(1);
      // No turn runs: a second stop is refused.
      expect((await w.api('POST', `/runs/${id}/turn/stop`)).status).toBe(409);
      // Edit the last message: the edited text resumes the session, the old one is superseded.
      const edited = await w.api<{ id: string; text: string }>('POST', `/runs/${id}/inputs/${last.id}/rerun`, {
        text: 'deploy shop to staging',
      });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(editedMessageOf(edited.body.text)).toEqual({ text: 'deploy shop to staging', edited: true });
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('deploy shop to staging')),
        30_000,
        'turn 2 with the edited message',
      );
      expect(w.db.repos.events.list({ type: 'run.input.superseded' })).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ input_id: last.id, by: edited.body.id }) }),
      ]);
      // Only the last message can be edited.
      expect((await w.api('POST', `/runs/${id}/inputs/${last.id}/rerun`, { text: 'x' })).status).toBe(409);
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});
