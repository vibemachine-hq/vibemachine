// Sleeping sessions wake on their scheduled wake-ups (VM-958, part of VM-950) on the real platform — master,
// in-process node, mock Claude CLI as local processes: a controller schedules a wake-up, is put to sleep (its process
// exits, the run turns idle), and the master resumes it at the wake-up with `--resume` and a wake message. An owner
// message resumes a sleeping controller the same way.
import type { Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

async function status(w: World, id: string, wanted: string[]): Promise<Run> {
  const end = Date.now() + 30_000;
  let run = w.db.repos.runs.get(id) as Run | undefined;
  while (run && !wanted.includes(run.status)) {
    run = await w.waitForRunStateChange(id, run.status, end - Date.now());
  }
  if (!run) throw new Error(`run ${id} is missing`);
  return run;
}

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

/** A Claude `ScheduleWakeup` tool call as the CLI prints it (the mock prints it verbatim). */
const wakeIn = (seconds: number, reason: string) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'toolu_wake1',
          name: 'ScheduleWakeup',
          input: { delaySeconds: seconds, reason, prompt: 'check the gate' },
        },
      ],
    },
  });

describe('sleeping sessions wake (VM-958)', () => {
  it(
    'a controller that scheduled a wake-up and went to sleep is resumed at that time with --resume',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      w.byMode.controller = JSON.stringify({
        turns: [
          { steps: [{ raw: wakeIn(1, 'gate running') }, 'I will check the gate when it is done.'] },
          { match: 'Scheduled wake-up', steps: ['Woke up: {{prompt}}'] },
          { steps: ['Got: {{prompt}}'] },
        ],
      });
      const said = await w.api<Run>('POST', '/projects/demo/controller', { text: 'Run the gate and report.' });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      const id = said.body.id;
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('check the gate when')),
        30_000,
        'turn 1',
      );
      const wake = w.app.transcripts!.activity(id).wake;
      expect(wake?.reason).toBe('gate running');
      // Sleep now: the process exits, the run is idle, nothing wakes it before the master's tick.
      const slept = await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' });
      expect(slept.status, JSON.stringify(slept.body)).toBe(200);
      const idle = await status(w, id, ['idle']);
      expect(idle.reason).toBe('put to sleep');
      // The wake-up time (1 s after turn 1) has passed: the tick resumes it.
      await until(() => Date.now() >= Date.parse(wake!.at), 5_000, 'the wake-up time');
      expect(await w.app.sessionWakeups!.tick()).toEqual([id]);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.startsWith('text: Woke up: Scheduled wake-up (gate running)')),
        30_000,
        'the woken turn',
      ).catch(async (e) => {
        throw new Error(`${e}\n${(await texts(w, id)).join('\n')}\n${w.diagnose(w.db.repos.runs.get(id) as Run)}`);
      });
      // The same session resumed (the mock CLI was started with --resume of its session id), and only once.
      expect(w.db.repos.runs.get(id)?.status).toMatch(/^(running|idle)$/);
      expect(await w.app.sessionWakeups!.tick()).toEqual([]);
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );

  it('an owner message resumes a sleeping controller', { timeout: 120_000 }, async () => {
    world = await createWorld({
      providers: ['claude'],
      config: { modes: { dev: CLAUDE }, controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' } },
    });
    const w = world;
    w.byMode.controller = JSON.stringify({ turns: [{ steps: ['Hello.'] }, { steps: ['Got: {{prompt}}'] }] });
    const said = await w.api<Run>('POST', '/projects/demo/controller', { text: 'Hi.' });
    const id = said.body.id;
    await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
    expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
    await status(w, id, ['idle']);
    // No wake-up scheduled: the tick leaves it asleep.
    expect(await w.app.sessionWakeups!.tick()).toEqual([]);
    const again = await w.api<Run>('POST', '/projects/demo/controller', { text: 'Are you there?' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.id).toBe(id);
    await eventually(
      async () => (await texts(w, id)).some((t) => t.includes('Got: Are you there?')),
      30_000,
      'the resumed turn',
    );
    await w.api<Run>('POST', `/runs/${id}/stop`, {});
    await w.waitEnded(id);
  });
});
