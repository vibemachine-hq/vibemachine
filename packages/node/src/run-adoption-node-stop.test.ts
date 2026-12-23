// VM-2284 (from the core bug hunt VM-2222): a restarted node waits for the master's answer before it takes a session
// over. Neither a stop of the node nor one of the run in that time is the master's refusal: the first leaves the session
// to the next node process (SPEC §6.1 step 4, VM-1661), the second takes it over and stops it, with push and exit.
import { NODE_WS_CLOSE } from '@vibem/shared';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, type WebSocketLike } from './agent.js';
import { TranscriptSpool } from './spool.js';
import {
  Containers,
  RUN,
  die,
  freshCreds,
  init,
  recorder,
  run,
  text,
  until,
  world,
  repo,
  branch,
  type World,
} from '../test/run-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

const away = () =>
  Promise.reject(Object.assign(new Error('the node is not connected to the master'), { code: 'disconnected' }));

/** Process 1 runs the session and is killed; process 2 re-adopts it while the master is away (or answers). */
async function restarted(boxes: Containers, master: 'away' | 'up' | NodeAgent, extra: Parameters<typeof run>[0] = {}) {
  const one = w.executor(boxes);
  const rec1 = recorder();
  one.attach(rec1.channel);
  await one.start(run(extra));
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), text('working'));
  await until(() => rec1.lines.length === 2 && w.adoptState()?.lines === 2, 5000, 'adoption state saved');
  die(one, boxes);
  const two = w.executor(boxes);
  // `back()`: the master answers from now on.
  let up = master !== 'away';
  const rec2 = recorder({ requestSecrets: () => (up ? Promise.resolve({ ...freshCreds }) : away()) });
  two.attach(typeof master === 'string' ? rec2.channel : (master as never));
  expect(await two.adoptRuns()).toEqual([RUN]);
  return { two, rec2, back: () => (up = true) };
}

/** The real node agent at a master that refuses its protocol, as after a master update (nodes/service.ts, hello). */
function refusedAgent() {
  return new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x', // secret-scan: allow (fake)
    hello: () => ({}) as never,
    heartbeat: () => ({}) as never,
    runs: {} as never,
    spool: new TranscriptSpool(join(w.tmp, 'spool')),
    connect: () => {
      const ws: WebSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () =>
          void setTimeout(() => ws.onclose?.({ code: NODE_WS_CLOSE.protocolMismatch, reason: 'protocol mismatch' }), 0),
        close: () => undefined,
      };
      setTimeout(() => ws.onopen?.({}), 0);
      return ws;
    },
  });
}

describe('a node stop while a re-adopted run waits for the master', () => {
  it('control: once the master answered, a node stop leaves the container running for the next process', async () => {
    const boxes = new Containers();
    const { two } = await restarted(boxes, 'up');
    await until(() => boxes.adopted.length === 1, 5000, 'adopted');
    await two.drain(50);
    expect({ exit: boxes.box().exit, stops: boxes.box().stops }).toEqual({ exit: undefined, stops: [] });
    boxes.detachAll();
    const three = w.executor(boxes);
    three.attach(recorder().channel);
    expect(await three.adoptRuns()).toEqual([RUN]);
  });

  it('a node stop before the master answered leaves the session running too', async () => {
    const boxes = new Containers();
    const { two } = await restarted(boxes, 'away');
    await two.drain(200);
    expect({ exit: boxes.box().exit, stops: boxes.box().stops }).toEqual({ exit: undefined, stops: [] });
  });

  it('a node that waits for its update, refused by the updated master, leaves the session running too', async () => {
    const boxes = new Containers();
    const agent = refusedAgent();
    const { two } = await restarted(boxes, agent);
    // main.ts: a refused agent ends the process (exit code 1); its service starts it again, which is this process.
    agent.start();
    await until(() => agent.state === 'incompatible', 5000, 'refused');
    agent.stop();
    await two.drain(200);
    expect({ exit: boxes.box().exit, stops: boxes.box().stops }).toEqual({ exit: undefined, stops: [] });
  });
});

describe('a stop of a run whose session waits to be taken over', () => {
  const work = { repos: [repo] } as never;

  it('takes the session over, stops it, pushes its commits and reports the end', async () => {
    const boxes = new Containers();
    const { two, rec2, back } = await restarted(boxes, 'away', work);
    expect(await two.stop(RUN, 'stopped by owner')).toBe(true);
    expect(rec2.exits).toEqual([]);
    back();
    await until(() => rec2.exits.length === 1, 5000, 'exit');
    expect(rec2.exits[0]).toMatchObject({
      outcome: 'stopped',
      reason: 'stopped by owner',
      branches: { workspace: branch },
    });
    expect(w.order).toContain(`push workspace ${branch}`);
    expect(boxes.box().stops[0]).toBe(10);
    expect(two.activeRuns()).toEqual([]);
  });

  it('does so for a run with an account lease too, also when a login holds the account', async () => {
    const boxes = new Containers();
    const { two, rec2, back } = await restarted(boxes, 'away', work);
    // The saved state names the lease of the session's account.
    const entry = JSON.parse(readFileSync(w.stateFile(), 'utf8')) as { adopt: { leaseKey?: string } };
    entry.adopt.leaseKey = 'claude-1';
    writeFileSync(w.stateFile(), JSON.stringify(entry));
    await two.drain(200);
    const three = w.executor(boxes);
    const rec3 = recorder({ requestSecrets: (id, o) => (ready ? rec2.channel.requestSecrets(id, o) : away()) });
    let ready = false;
    three.attach(rec3.channel);
    expect(await w.locks.tryAcquire('claude-1', 'login-1')).toBe(true);
    expect(await three.adoptRuns()).toEqual([RUN]);
    await three.stop(RUN, 'stopped by owner');
    back();
    ready = true;
    await until(() => rec3.exits.length === 1, 5000, 'exit');
    expect(rec3.exits[0]).toMatchObject({ outcome: 'stopped', branches: { workspace: branch } });
    expect(rec3.exits[0]!.work_kept).toBeUndefined();
  });

  it('a kill gets no grace', async () => {
    const boxes = new Containers();
    const { two, rec2, back } = await restarted(boxes, 'away', work);
    await two.stop(RUN, 'killed by owner', true);
    back();
    await until(() => rec2.exits.length === 1, 5000, 'exit');
    expect(boxes.box().stops[0]).toBe(0);
  });

  it('when the node stops as well, the session ends and the next node process reports the stop', async () => {
    const boxes = new Containers();
    const { two, rec2 } = await restarted(boxes, 'away', work);
    await two.stop(RUN, 'stopped by owner');
    await two.drain(1000);
    expect(boxes.box().stops).toEqual([0]);
    expect(rec2.exits).toEqual([]);
    const three = w.executor(boxes);
    const rec3 = recorder();
    three.attach(rec3.channel);
    expect(await three.adoptRuns()).toEqual([RUN]);
    await until(() => rec3.exits.length === 1, 5000, 'exit');
    expect(rec3.exits[0]).toMatchObject({
      outcome: 'stopped',
      reason: 'stopped by owner',
      branches: { workspace: branch },
    });
  });
});
