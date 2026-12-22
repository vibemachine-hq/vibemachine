// VM-2222 (core bug hunt 2026-12-22): on a node stop main.ts closes the channel (`agent.stop()`) before it drains the
// runs (`runs.drain()`). A run that finishes in between has its state file dropped and its `run.exit` put into the
// agent's in-memory queue, which dies with the process: after the restart the master ends it `lost` ("the node
// restarted"), never merges the branch the node pushed and does its tasks again. Expected (VM-630, VM-1295; drain():
// "every run execution in progress has finished its bookkeeping — exit report"): the exit reaches the master.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, type WebSocketLike } from '../../../../packages/node/src/agent.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import type { RunExecutor } from '../../../../packages/node/src/runs.js';
import { join } from 'node:path';
import { Containers, RUN, branch, freshCreds, init, repo, result, run, until, world, type World } from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

type Msg = { type: string; run_id?: string; request_id?: string; active_runs?: string[]; branches?: object };

/** The master's side of a connection: welcomes, hands the session env, acks transcripts; keeps what arrived. */
class MasterSocket implements WebSocketLike {
  readyState = 1;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  readonly got: Msg[] = [];
  constructor() {
    setTimeout(() => this.onopen?.({}), 0);
  }
  private say(msg: object): void {
    setTimeout(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(msg) }), 0);
  }
  send(data: string): void {
    const m = JSON.parse(data) as Msg & { entries?: { seq: number }[] };
    this.got.push(m);
    if (m.type === 'hello')
      this.say({
        type: 'welcome',
        node_id: '01JQ0000000000000000000001',
        name: 'pi',
        proto: 49,
        heartbeat_interval_ms: 0,
        at: new Date().toISOString(),
      });
    if (m.type === 'secrets.request')
      this.say({ type: 'secrets.result', request_id: m.request_id, ok: true, env: freshCreds });
    if (m.type === 'run.event') this.say({ type: 'run.ack', run_id: m.run_id, seq: m.entries!.at(-1)!.seq });
  }
  close(): void {
    this.readyState = 3;
  }
}

/** One node process: an executor on the shared data dir and its agent. */
function nodeProcess(boxes: Containers, push?: () => Promise<void>) {
  const sockets: MasterSocket[] = [];
  const ex: RunExecutor = w.executor(boxes);
  if (push) (ex as unknown as { opts: { workspace: { push: unknown } } }).opts.workspace.push = push;
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x', // secret-scan: allow (fake)
    hello: () => ({ active_runs: ex.activeRuns() }) as never,
    heartbeat: () => ({}) as never,
    connect: () => {
      const s = new MasterSocket();
      sockets.push(s);
      return s;
    },
    runs: ex as never,
    spool: new TranscriptSpool(join(w.tmp, 'spool')),
    initialBackoffMs: 10,
  });
  ex.attach(agent as never);
  agent.start();
  return { ex, agent, sockets, got: () => sockets.flatMap((s) => s.got) };
}

async function finishing(boxes: Containers, push?: () => Promise<void>) {
  const p = nodeProcess(boxes, push);
  await until(() => p.agent.state === 'connected', 5000, 'connected');
  await p.ex.start(run({ repos: [repo] } as never));
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), result('done'));
  await until(() => p.got().some((m) => m.type === 'run.event'), 5000, 'transcript');
  return p;
}

describe('VM-2222 a run that finishes while its node stops', () => {
  it('control: without a stop its exit names the pushed branch', async () => {
    const boxes = new Containers();
    const p = await finishing(boxes);
    boxes.finish('c1', 0);
    await until(() => p.got().some((m) => m.type === 'run.exit'), 5000, 'run.exit');
    expect(p.got().find((m) => m.type === 'run.exit')).toMatchObject({ run_id: RUN, branches: { workspace: branch } });
    p.agent.stop();
  });

  it.each([
    ['finishes by itself', 0],
    ['is stopped by the same shutdown (reboot, restart of Docker)', 143],
  ])('a session that %s: its exit, or at least the run, reaches the master', async (_what, code) => {
    const boxes = new Containers();
    let pushed!: () => void;
    let pushing = false;
    const push = () => {
      pushing = true;
      return new Promise<void>((r) => (pushed = r));
    };
    const p = await finishing(boxes, push);
    boxes.finish('c1', code);
    await until(() => pushing, 5000, 'the post-run push');
    // main.ts on SIGTERM: agent.stop(), … , runs.drain(). The push ends inside the drain.
    p.agent.stop();
    const drained = p.ex.drain();
    pushed();
    await drained;
    // The next node process.
    const next = nodeProcess(boxes);
    await next.ex.adoptRuns();
    await until(() => next.agent.state === 'connected', 5000, 'connected again');
    await next.ex.reapOrphans();
    await until(() => next.got().some((m) => m.type === 'run.exit' || m.type === 'run.salvaged'), 1000).catch(
      () => undefined,
    );
    const hello = next.got().find((m) => m.type === 'hello');
    expect({
      exitReported: [...p.got(), ...next.got()].some((m) => m.type === 'run.exit' || m.type === 'run.salvaged'),
      listedInHello: hello?.active_runs?.includes(RUN) ?? false,
    }).toEqual({ exitReported: true, listedInHello: true });
    next.agent.stop();
  });
});
