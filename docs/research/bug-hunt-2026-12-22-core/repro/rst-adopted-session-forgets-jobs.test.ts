// VM-2222 (core bug hunt 2026-12-22): a node restart makes every waiting session end. A work session that ended its turn
// to wait for a scheduled wake-up, a background command or background subagents keeps its stdin open (VM-213, VM-338,
// VM-1501). What it waits for is not in the adoption state, so the next node process takes the re-adopted session for
// one with nothing pending: it closes its stdin at once and stops it, with its subagents, after the leftover grace
// (5 min). Expected (SPEC §6.1 step 4, VM-1661/1673): the run "outlives a restart of its node agent"; it waits on.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Containers,
  RUN,
  die,
  init,
  recorder,
  result,
  run,
  tool,
  until,
  within,
  world,
  type World,
} from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

const GRACE_MS = 150;
const opts = { stdinRelay: true, leftoverGraceMs: GRACE_MS, leftoverNoticeMs: 20 };
/** Claude Code reports a background subagent as a task that started (as in runs.test.ts, VM-1501). */
const subagent = [
  tool('Agent', { description: 'inventory', prompt: 'list x' }, 'a1'),
  JSON.stringify({
    type: 'system',
    subtype: 'task_started',
    task_id: 'task1',
    tool_use_id: 'a1',
    description: 'inventory',
    subagent_type: 'general-purpose',
    is_backgrounded: true,
    task_type: 'local_agent',
  }),
];
const waits = {
  'a scheduled wake-up': [tool('ScheduleWakeup', { delaySeconds: 1500, prompt: 'check the gate', reason: 'gate' })],
  'a background command': [tool('Bash', { command: 'pnpm test', run_in_background: true })],
  'a background subagent': subagent,
};

/** A session that ended its turn with something pending; `restart` = the node process is replaced while it waits. */
async function waiting(pending: string[], restart: boolean) {
  const boxes = new Containers();
  const one = w.executor(boxes, opts);
  const rec = recorder();
  one.attach(rec.channel);
  await one.start(run());
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  const lines = [init(), ...pending, result('waiting for it')];
  boxes.print('c1', ...lines);
  await until(() => rec.lines.length === lines.length, 5000, 'transcript');
  await until(() => w.adoptState()?.lines === lines.length, 5000, 'adoption state');
  // The wait began: stdin stays open.
  expect(boxes.box().inputEnded).toBe(false);
  if (restart) {
    die(one, boxes);
    const two = w.executor(boxes, opts);
    two.attach(recorder().channel);
    expect(await two.adoptRuns()).toEqual([RUN]);
    await until(() => boxes.adopted.length === 1, 5000, 're-adopted');
  }
  // Well past the leftover grace (5 min in production), far below the hold (10 min; 1500 s for the wake-up).
  await within(() => boxes.box().stops.length > 0, GRACE_MS * 4);
  return { inputEnded: boxes.box().inputEnded, stops: boxes.box().stops.length };
}

describe.each(Object.entries(waits))('VM-2222 a session that waits for %s', (_what, pending) => {
  it('control: waits on while its node process lives', async () => {
    expect(await waiting(pending, false)).toEqual({ inputEnded: false, stops: 0 });
  });
  it('waits on after a node restart', async () => {
    expect(await waiting(pending, true)).toEqual({ inputEnded: false, stops: 0 });
  });
});
