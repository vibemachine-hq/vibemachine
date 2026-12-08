// VM-1223 bug hunt (node): a run.exit written to a socket that is already dead (network drop not yet noticed: the
// liveness check needs ≥ 30 s) is gone for good. Transcript entries are acked and replayed (task 39); run reports are
// fire-and-forget. After the reconnect the run is neither in `hello.active_runs` nor re-reported, so the master's
// onNodeSessions ends a run that succeeded (and pushed) as `lost` ("the node restarted; the session is gone"): no
// merge, its task goes back to ready and runs again.
import { afterEach, expect, it, vi } from 'vitest';
import { NodeAgent, type WebSocketLike } from '../../../../packages/node/src/agent.js';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  /** What actually reached the master over this socket. */
  delivered: { type: string; run_id?: string; active_runs?: string[] }[] = [];
  /** A half-open connection: send() succeeds locally, nothing arrives. */
  dead = false;
  send(data: string): void {
    if (!this.dead) this.delivered.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
}

afterEach(() => vi.useRealTimers());

it('a run.exit sent into a dead connection reaches the master after the reconnect', () => {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const RUN = '01JQ00000000000000000000B2';
  // The run is active until its exit is reported, as in runs.ts activeRuns().
  let active = [RUN];
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({ active_runs: active }) as never,
    heartbeat: () => ({}) as never,
    connect: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    initialBackoffMs: 100,
    random: () => 0.5,
    now: () => Date.now(),
  });
  const welcome = (s: FakeSocket) =>
    s.onmessage?.({
      data: JSON.stringify({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'deck',
        proto: 32,
        heartbeat_interval_ms: 0,
        at: new Date().toISOString(),
      }),
    });
  agent.start();
  sockets[0]!.readyState = 1;
  sockets[0]!.onopen?.({});
  welcome(sockets[0]!);
  // The network drops; the socket still looks open. The run finishes now and its exit goes into the void.
  sockets[0]!.dead = true;
  agent.reportRun({ type: 'run.exit', run_id: RUN, at: new Date().toISOString(), outcome: 'success' } as never);
  active = [];
  // The drop is noticed; the agent reconnects.
  sockets[0]!.onclose?.({ code: 1006, reason: '' });
  vi.advanceTimersByTime(100);
  sockets[1]!.readyState = 1;
  sockets[1]!.onopen?.({});
  welcome(sockets[1]!);
  const got = sockets[1]!.delivered;
  const hello = got.find((m) => m.type === 'hello');
  const exitResent = got.some((m) => m.type === 'run.exit' && m.run_id === RUN);
  // Like a queued exit (VM-630): the run still counts as active in the hello and its exit follows the welcome.
  expect({ inHello: hello?.active_runs?.includes(RUN) ?? false, exitResent }).toEqual({
    inHello: true,
    exitResent: true,
  });
  agent.stop();
});
