// VM-2222: the node remembers a `limit` event for the whole process (`tally.limit`, runs.ts) and reports the exit as
// `limited` even when the agent worked on and its last result was ok; only `interrupted` is cleared by an ok result.
// So a chat that hit a limit once, answered again after the reset and later goes to sleep ENDS (its context is gone)
// instead of going idle, and a work run that went on after a limit and finished its task is parked "until the reset",
// nothing merged. Expected: SPEC §10 "A session ends only on Fresh context, the owner's Stop or an
// unrecoverable error"; VM-1677 keeps runs that stopped on a limit, not finished ones.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Containers, RUN, init, recorder, result, run, text, until, world, type World } from './node-harness.js';

/** The recorded lines of a turn that hit the 5-hour limit: the error message and the failed result. */
const [, limitMessage, limitResult] = readFileSync(
  join(import.meta.dirname, '../../../../packages/agent-adapters/test/fixtures/claude/five-hour-limit.jsonl'),
  'utf8',
)
  .split('\n')
  .filter(Boolean);

/** A background command as the CLI reports it: the call, its start, and the notification of its end. */
const [, job, jobStarted, , , , , jobEnded] = readFileSync(
  join(import.meta.dirname, '../../../../packages/agent-adapters/test/fixtures/claude/background.jsonl'),
  'utf8',
)
  .split('\n')
  .filter(Boolean);

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

/** Plays a chat turn by turn (one message each after the first) and returns how its session ends when it goes idle. */
async function chat(turns: string[][]) {
  const rt = new Containers();
  const rec = recorder();
  const ex = w.executor(rt, { interactiveIdleMs: 60, inputQuietMs: 10 });
  ex.attach(rec.channel);
  await ex.start(run({ mode: 'chat', interactive: { idle_minutes: 30 } } as never));
  await until(() => rt.boxes.has('c1'), 5000, 'container');
  const results = () => rec.events.filter((e) => e.kind === 'result').length;
  for (const [i, lines] of turns.entries()) {
    if (i > 0) await ex.input(RUN, `message ${i}`);
    rt.print('c1', ...lines);
    await until(() => results() === i + 1, 5000, `result ${i + 1}`);
  }
  await until(() => rt.box().inputEnded, 5000, 'idle time over');
  rt.finish('c1', 0);
  await until(() => rec.exits.length === 1, 5000, 'exit');
  return rec.exits[0]!;
}

it('control: a chat without a limit goes idle and stays resumable', async () => {
  expect((await chat([[init(), result('one')], [result('two')]])).outcome).toBe('idle');
});

it('a chat that answered again after its limit goes idle, it does not end', async () => {
  const exit = await chat([[init(), result('one')], [limitMessage!, limitResult!], [text('back'), result('three')]]);
  expect(exit.outcome).toBe('idle');
});

/** Plays a work run whose session goes on for the lines after its first result, and returns how it ends. */
async function work(first: string[], then: string[]) {
  const rt = new Containers();
  const rec = recorder();
  const ex = w.executor(rt, { inputQuietMs: 10 });
  ex.attach(rec.channel);
  await ex.start(run({ limit_keep: { after_s: 0 } } as never));
  await until(() => rt.boxes.has('c1'), 5000, 'container');
  const results = () => rec.events.filter((e) => e.kind === 'result').length;
  rt.print('c1', ...first);
  await until(() => results() === 1, 5000, 'first result');
  if (then.length) {
    // The node keeps the session open for the background command, whatever the first result was.
    expect(rt.box().inputEnded).toBeFalsy();
    rt.print('c1', ...then);
    await until(() => results() === 2, 5000, 'second result');
  }
  await until(() => rt.box().inputEnded, 5000, 'stdin closed');
  rt.finish('c1', 0);
  await until(() => rec.exits.length === 1, 5000, 'exit');
  return { outcome: rec.exits[0]!.outcome, kept: rec.exits[0]!.session_kept ?? false };
}

it('control: a work run whose background command ends after a good turn succeeds', async () => {
  const end = await work([init(), job!, jobStarted!, result('waiting for the gate')], [jobEnded!, result('done')]);
  expect(end).toEqual({ outcome: 'succeeded', kept: false });
});

it('control: a work run that stopped on its limit is limited and keeps its session', async () => {
  expect(await work([init(), limitMessage!, limitResult!], [])).toEqual({ outcome: 'limited', kept: true });
});

it('a work run that went on after its limit and finished its task succeeded', async () => {
  // The turn fails on the limit while its background command still runs. The command ends, the CLI starts the next
  // turn by itself (the limit is over by then) and the agent finishes the task.
  const first = [init(), job!, jobStarted!, limitMessage!, limitResult!];
  const end = await work(first, [jobEnded!, text('The gate is green, the task is done.'), result('done')]);
  expect(end).toEqual({ outcome: 'succeeded', kept: false });
});

it('a work run whose subagent met the limit of another model, but that finished its task, succeeded', async () => {
  // The CLI prints no text of subagents by default, but the rate limit event is about the session's requests.
  const limitOfOtherModel = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: 1796547600, rateLimitType: 'seven_day_opus' },
    session_id: 'S1',
  });
  const end = await work([init(), limitOfOtherModel, text('The subagent failed, I did it myself.'), result('done')], []);
  expect(end).toEqual({ outcome: 'succeeded', kept: false });
});
