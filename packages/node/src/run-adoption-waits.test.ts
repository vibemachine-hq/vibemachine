// VM-2287 (from the core bug hunt VM-2222): the next node process must know what a session it takes over waits for (a
// wake-up, background jobs, subagents) and that the owner paused it (SPEC §6.1 step 4, §17.29).
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerRunControl } from './docker/run-control.js';
import {
  Containers,
  RUN,
  die,
  init,
  recorder,
  repo,
  result,
  run,
  text,
  tool,
  until,
  within,
  world,
  type World,
} from '../test/run-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

const GRACE_MS = 150;
const opts = { stdinRelay: true, leftoverGraceMs: GRACE_MS, leftoverNoticeMs: 20 };
const task = (subtype: string, extra: object) =>
  JSON.stringify({ type: 'system', subtype, task_id: 'task1', tool_use_id: 'a1', ...extra });
/** Claude Code reports a background subagent as a task that started (VM-1501). */
const subagent = [
  tool('Agent', { description: 'inventory', prompt: 'list x' }, 'a1'),
  task('task_started', {
    description: 'inventory',
    subagent_type: 'general-purpose',
    is_backgrounded: true,
    task_type: 'local_agent',
  }),
];
const wakeUp = (delaySeconds: number) =>
  tool('ScheduleWakeup', { delaySeconds, prompt: 'check the gate', reason: 'gate' });
const job = tool('Bash', { command: 'pnpm test', run_in_background: true });

/** A session that printed `lines`; `restart()` replaces its node process (`down` runs while there is none). */
async function session(lines: string[], extra: Parameters<World['executor']>[1] = opts) {
  const boxes = new Containers();
  const one = w.executor(boxes, extra);
  const rec = recorder();
  one.attach(rec.channel);
  await one.start(run());
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), ...lines);
  await until(() => w.adoptState()?.lines === lines.length + 1, 5000, 'adoption state');
  const restart = async (down: () => void = () => undefined) => {
    die(one, boxes);
    down();
    const two = w.executor(boxes, extra);
    const rec2 = recorder();
    two.attach(rec2.channel);
    expect(await two.adoptRuns()).toEqual([RUN]);
    await until(() => boxes.adopted.length === 1, 5000, 're-adopted');
    return { two, rec2 };
  };
  /** Well past the leftover grace (5 min in production), far below the hold. */
  const later = async () => {
    await within(() => boxes.box().stops.length > 0, GRACE_MS * 4);
    return { inputEnded: boxes.box().inputEnded, stops: boxes.box().stops.length };
  };
  return { boxes, restart, later };
}
const WAITS = { inputEnded: false, stops: 0 };

describe('a session that waits when its node restarts (VM-2287)', () => {
  it.each([
    ['a scheduled wake-up', [wakeUp(1500)]],
    ['a background command', [job]],
    ['a background subagent', subagent],
  ])('for %s: it waits on', async (_what, pending) => {
    const s = await session([...pending, result('waiting for it')]);
    expect(s.boxes.box().inputEnded).toBe(false);
    await s.restart();
    expect(await s.later()).toEqual(WAITS);
  });

  it('for a job that ends while no node runs: its turn is read, then the session is let go', async () => {
    const s = await session([...subagent, result('waiting for it')]);
    const { rec2 } = await s.restart(() =>
      s.boxes.print('c1', task('task_notification', { status: 'completed', summary: 'done' }), text('it is done')),
    );
    await until(() => rec2.lines.length >= 2);
    expect(s.boxes.box().inputEnded).toBe(false);
    s.boxes.print('c1', result('all done'));
    await until(() => s.boxes.box().inputEnded);
  });

  it('for a wake-up that came while no node ran: its turn keeps the input', async () => {
    // Every look at the clock is later than the one before, as on a busy node (VM-2898).
    let looks = 0;
    const now = () => Date.now() + 2 * looks++;
    const s = await session([wakeUp(1500), result('waiting for it')], { ...opts, now });
    const { rec2 } = await s.restart(() => {
      const state = JSON.parse(readFileSync(w.stateFile(), 'utf8')) as { adopt: { waits: { wakeAt: number } } };
      state.adopt.waits.wakeAt = Date.now() - 1000;
      writeFileSync(w.stateFile(), JSON.stringify(state));
      s.boxes.print('c1', text('the gate is green'));
    });
    await until(() => rec2.lines.length === 1);
    expect(await s.later()).toEqual(WAITS);
    s.boxes.print('c1', result('all done'));
    await until(() => s.boxes.box().inputEnded);
  });

  it('in a turn it started itself: the turn goes on with its input open', async () => {
    const s = await session([wakeUp(1500), result('waiting for it'), text('the wake-up came, a long step')]);
    await s.restart();
    expect(await s.later()).toEqual(WAITS);
    s.boxes.print('c1', result('all done'));
    await until(() => s.boxes.box().inputEnded);
  });

  it('with nothing pending, or its summary written: it is let go and stopped after the grace, as before', async () => {
    for (const pending of [[], [job, tool('Bash', { command: 'vibem summary "done"' }, 't2')]]) {
      await w.close();
      w = await world();
      const s = await session([...pending, result('done')], { ...opts, leftoverGraceMs: 400 });
      await s.restart();
      expect(s.boxes.box().stops).toEqual([]);
      await until(() => s.boxes.box().stops.length > 0);
      expect(s.boxes.box().inputEnded).toBe(true);
    }
  });
});

/** The real Docker control on an Engine API that knows one run container; it outlives the node process. */
function engine() {
  const docker = { state: 'running', updates: 0 };
  const control = new DockerRunControl({
    json: ((method: string, path: string) => {
      if (method === 'GET')
        return Promise.resolve([{ Id: 'c1', Names: [`/vibem-run-${RUN.toLowerCase()}`], State: docker.state }]);
      const verb = path.split('/').pop()!;
      if (verb === 'update') docker.updates++;
      else docker.state = verb === 'pause' ? 'paused' : 'running';
      return Promise.resolve(undefined);
    }) as never,
    exec: () => Promise.resolve(''),
  });
  return { docker, control };
}

describe('a run under manual control when its node restarts (VM-2287)', () => {
  type Executor = ReturnType<World['executor']>;
  async function restarted(before: (ex: Executor) => Promise<unknown>, down: () => void = () => undefined) {
    const boxes = new Containers();
    const { docker, control } = engine();
    const one = w.executor(boxes, { control });
    one.attach(recorder().channel);
    await one.start(run({ repos: [repo] as never }));
    await until(() => boxes.boxes.size === 1, 5000, 'container');
    boxes.print('c1', init(), text('working'));
    await until(() => w.adoptState()?.lines === 2, 5000, 'adoption state');
    await before(one);
    die(one, boxes);
    down();
    const two = w.executor(boxes, { control });
    two.attach(recorder().channel);
    expect(await two.adoptRuns()).toEqual([RUN]);
    // Controllable once its handle and start time are set, a moment after the take-over.
    await until(() => two.adoptableRuns().length === 1 && two.sheddable().length === 1, 5000, 're-adopted');
    return { two, docker };
  }
  const pause = (ex: Executor) => ex.control(RUN, { action: 'pause' });

  it('stays paused, also when its branch is read, until Resume', async () => {
    const { two, docker } = await restarted(pause);
    await two.gitStatus(RUN);
    expect(docker.state).toBe('paused');
    expect((await two.control(RUN, { action: 'resume' })).paused_at).toBeNull();
    expect(docker.state).toBe('running');
  });

  it('Resume works for a pause an older node did not record', async () => {
    const { two, docker } = await restarted(pause, () => {
      const state = JSON.parse(readFileSync(w.stateFile(), 'utf8')) as { adopt: Record<string, unknown> };
      delete state.adopt['control'];
      delete state.adopt['waits'];
      writeFileSync(w.stateFile(), JSON.stringify(state));
    });
    await two.control(RUN, { action: 'resume' });
    expect(docker.state).toBe('running');
  });

  it("keeps the owner's limits, and gives back what the load shedder took", async () => {
    const own = await restarted((ex) => ex.control(RUN, { action: 'limits', cpus: 3, memory_mb: 2048 }));
    expect(own.two.sheddable()).toMatchObject([{ cpus: 3, pinned: true, shed: false }]);
    expect(await own.two.control(RUN, { action: 'time_limit', max_run_minutes: 9 })).toMatchObject({
      cpus: 3,
      memory_mb: 2048,
    });
    await w.close();
    w = await world();
    const shed = await restarted((ex) => ex.shed(RUN, 0.5, 'less'));
    expect(shed.two.sheddable()).toMatchObject([{ cpus: 0.5, shed: true }]);
    await shed.two.unshed(RUN, 'back');
    expect(shed.docker.updates).toBe(2);
    expect(shed.two.sheddable()).toMatchObject([{ cpus: 1, shed: false }]);
  });
});
