// VM-1295 (found by the backend bug hunt VM-1223): a run.exit written to a socket that is already dead (network drop not yet noticed: the
// liveness check needs ≥ 30 s) is gone for good. Transcript entries are acked and replayed (task 39); run reports are
// fire-and-forget. After the reconnect the run is neither in `hello.active_runs` nor re-reported, so the master's
// onNodeSessions ends a run that succeeded (and pushed) as `lost` ("the node restarted; the session is gone"): no
// merge, its task goes back to ready and runs again.
import { afterEach, expect, it, vi } from 'vitest';
import { NodeAgent, type WebSocketLike } from './agent.js';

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

/** An agent on fake timers whose master acknowledges heartbeats when told to (VM-1295). */
function setup() {
  vi.useFakeTimers();
  const sockets: FakeSocket[] = [];
  const state = { active: [] as string[] };
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({ active_runs: state.active }) as never,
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
  const open = async (s: FakeSocket) => {
    s.readyState = 1;
    s.onopen?.({});
    s.onmessage?.({
      data: JSON.stringify({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'deck',
        proto: 32,
        heartbeat_interval_ms: 1000,
        at: new Date().toISOString(),
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
  };
  const ack = (s: FakeSocket) =>
    s.onmessage?.({ data: JSON.stringify({ type: 'heartbeat.ack', at: new Date().toISOString() }) });
  const reconnect = async () => {
    sockets.at(-1)!.onclose?.({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(100);
    await open(sockets.at(-1)!);
    return sockets.at(-1)!;
  };
  return { agent, sockets, state, open, ack, reconnect };
}

const exitOf = (run: string) => ({ type: 'run.exit', run_id: run, at: new Date().toISOString(), outcome: 'success' });
const RUN2 = '01JQ00000000000000000000C3';

it('an exit the master confirmed (an ack of a later heartbeat) is not sent again', async () => {
  const { agent, sockets, open, ack, reconnect } = setup();
  agent.start();
  await open(sockets[0]!);
  expect(sockets[0]!.delivered.filter((m) => m.type === 'heartbeat')).toHaveLength(1);
  agent.reportRun(exitOf(RUN2) as never);
  // The ack of the heartbeat sent before the exit proves nothing.
  ack(sockets[0]!);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets[0]!.delivered.filter((m) => m.type === 'heartbeat')).toHaveLength(2);
  ack(sockets[0]!);
  const next = await reconnect();
  expect(next.delivered.find((m) => m.type === 'hello')?.active_runs).toEqual([]);
  expect(next.delivered.some((m) => m.type === 'run.exit')).toBe(false);
  agent.stop();
});

it('an unconfirmed exit is sent again after each reconnect until it is older than 10 minutes', async () => {
  // A master that never acknowledges heartbeats (older ones): no liveness timeout, the socket stays until it closes.
  const { agent, sockets, open, reconnect } = setup();
  agent.start();
  await open(sockets[0]!);
  agent.reportRun(exitOf(RUN2) as never);
  let next = await reconnect();
  expect(next.delivered.find((m) => m.type === 'hello')?.active_runs).toEqual([RUN2]);
  expect(next.delivered.filter((m) => m.type === 'run.exit')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect(sockets).toHaveLength(2);
  next = await reconnect();
  expect(next.delivered.find((m) => m.type === 'hello')?.active_runs).toEqual([]);
  expect(next.delivered.some((m) => m.type === 'run.exit')).toBe(false);
  agent.stop();
});
