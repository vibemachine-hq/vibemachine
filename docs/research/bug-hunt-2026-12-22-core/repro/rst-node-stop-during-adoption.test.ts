// VM-2222 (core bug hunt 2026-12-22): a node process that is stopped while a run it re-adopts still waits for the
// master's env (master restarting, network down, a failed node update rolled back) kills the run's container with grace
// 0 on its way out, although "the next node process adopts or salvages it" (comment in runs.ts adoptRun). Expected (SPEC
// §6.1 step 4, VM-1661): a Docker or host run outlives a restart of its node agent; the next process re-adopts it.
import { NODE_WS_CLOSE } from '../../../../packages/shared/src/index.js';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, type WebSocketLike } from '../../../../packages/node/src/agent.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import { Containers, RUN, die, init, recorder, run, text, until, world, type World } from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

const away = () =>
  Promise.reject(Object.assign(new Error('the node is not connected to the master'), { code: 'disconnected' }));

/** Process 1 runs the session and is killed; process 2 re-adopts it while the master is away (or answers). */
async function restarted(boxes: Containers, master: 'away' | 'up' | NodeAgent) {
  const one = w.executor(boxes);
  const rec1 = recorder();
  one.attach(rec1.channel);
  await one.start(run());
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), text('working'));
  await until(() => rec1.lines.length === 2 && w.adoptState()?.lines === 2, 5000, 'adoption state saved');
  die(one, boxes);
  const two = w.executor(boxes);
  const rec2 = recorder(master === 'away' ? { requestSecrets: away } : {});
  two.attach(typeof master === 'string' ? rec2.channel : (master as never));
  expect(await two.adoptRuns()).toEqual([RUN]);
  return { two, rec2 };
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
        send: () => void setTimeout(() => ws.onclose?.({ code: NODE_WS_CLOSE.protocolMismatch, reason: 'protocol mismatch' }), 0),
        close: () => undefined,
      };
      setTimeout(() => ws.onopen?.({}), 0);
      return ws;
    },
  });
}

describe('VM-2222 a node stop while a re-adopted run waits for the master', () => {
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
