// A half-open node connection (task VM-642): the sweep closes a greeted connection that sent nothing past the
// unreachable limit, so the node can be declared lost and its runs ended; the in-process node is left alone.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { nodeProblems, OVERLOAD_SILENCE_MS } from './problems.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: number[] = [];
  terminated = 0;
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  // A half-open socket: close() starts a handshake that never completes, so no 'close' event fires.
  close(code?: number): void {
    this.closed.push(code ?? 0);
  }
  terminate(): void {
    this.terminated++;
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let mdb: MasterDatabase;
let svc: NodeService;
let nowMs = Date.parse('2026-12-03T12:00:00.000Z');
const lost: [string, number][] = [];

beforeEach(() => {
  mdb = memoryDb();
  nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  lost.length = 0;
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    unreachableAfterMs: 60_000,
    lostAfterMs: 120_000,
    now: () => nowMs,
  });
  svc.runReports = {
    status: () => undefined,
    exit: () => undefined,
    unreachable: (node: { name: string }, minutes: number) => void lost.push([node.name, minutes]),
  } as never;
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

async function connect(name: string, capabilities: Record<string, unknown> = {}) {
  const node = mdb.repos.nodes.create({ name, arch: 'amd64' });
  const sock = new FakeSocket();
  svc.attach(node.id, sock);
  sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'amd64', capabilities });
  await flush();
  const beat = () => sock.emit({ type: 'heartbeat', heartbeat: { at: new Date(nowMs).toISOString() } });
  beat();
  return { node, sock, beat };
}

describe('silent node connections (VM-642)', () => {
  it('a connection silent past the limit is closed, the node goes unreachable and then lost', async () => {
    const deck = await connect('deck');
    const pi = await connect('pi');
    // 50 s on: both quiet but inside the limit, pi heartbeats.
    nowMs += 50_000;
    pi.beat();
    svc.sweep();
    expect(svc.connected(deck.node.id)).toBe(true);
    // 70 s: deck sent nothing for 70 s (its machine is gone, the socket half-open) → closed and given up.
    nowMs += 20_000;
    pi.beat();
    expect(svc.sweep().map((n) => n.name)).toEqual(['deck']);
    expect(deck.sock.closed).toEqual([4410]);
    expect(deck.sock.terminated).toBe(1);
    expect(svc.connected(deck.node.id)).toBe(false);
    expect(svc.connected(pi.node.id)).toBe(true);
    expect(pi.sock.closed).toEqual([]);
    expect(mdb.repos.nodes.get(deck.node.id)!.status).toBe('unreachable');
    // Past the lost grace: its runs are given up (before VM-642 the open socket kept it "connected" for hours).
    nowMs += 120_000;
    pi.beat();
    svc.sweep();
    expect(lost).toEqual([['deck', 3]]);
  });

  it('every message counts as a sign of life; a reconnect gets a fresh connection', async () => {
    const deck = await connect('deck');
    nowMs += 55_000;
    deck.sock.emit({ type: 'command.result', request_id: 'gone', ok: true, result: {} });
    nowMs += 55_000;
    svc.sweep();
    // The last heartbeat is 110 s old (unreachable), but the socket spoke 55 s ago: it stays open.
    expect(deck.sock.closed).toEqual([]);
    expect(svc.connected(deck.node.id)).toBe(true);
    // The node reconnects later on a new socket: the old one is replaced, the new one is live.
    const sock = new FakeSocket();
    svc.attach(deck.node.id, sock);
    sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'amd64' });
    await flush();
    expect(svc.connected(deck.node.id)).toBe(true);
  });

  it('an overloaded node is kept (channel, status, runs) for 5 min without heartbeats and shows overloaded (VM-1043)', async () => {
    const deck = await connect('deck');
    const pi = await connect('pi');
    // Its last heartbeat showed load 98 on 8 cores; then the starved agent goes quiet.
    deck.sock.emit({
      type: 'heartbeat',
      heartbeat: {
        at: new Date(nowMs).toISOString(),
        cpus: 8,
        load: [98, 80, 43],
        ram: { total_mb: 14834, free_mb: 867 },
      },
    });
    // pi had a slow collection but normal load: that counts as overloaded too.
    pi.sock.emit({
      type: 'heartbeat',
      heartbeat: { at: new Date(nowMs).toISOString(), cpus: 4, load: [1, 1, 1], slow_collect_s: 40 },
    });
    nowMs += 3 * 60_000;
    expect(svc.sweep()).toEqual([]);
    expect(svc.connected(deck.node.id)).toBe(true);
    expect(deck.sock.closed).toEqual([]);
    const node = mdb.repos.nodes.get(deck.node.id)!;
    expect(node.status).toBe('ready');
    const problems = nodeProblems(node, { now: nowMs });
    expect(problems.map((p) => p.code)).toEqual(['overloaded']);
    expect(problems[0]).toMatchObject({ severity: 'warning', title: 'Overloaded — load 98/8' });
    expect(problems[0]!.message).toMatch(/^load 98\.0 on 8 cores; last heartbeat 180 s ago\. It takes no new runs/);
    expect(nodeProblems(mdb.repos.nodes.get(pi.node.id)!, { now: nowMs })[0]!.message).toMatch(
      /^heartbeat collection stalled 40 s; last heartbeat 180 s ago/,
    );
    // Past the overload allowance: offline after all, the channel closes.
    nowMs += OVERLOAD_SILENCE_MS - 3 * 60_000 + 1000;
    expect(
      svc
        .sweep()
        .map((n) => n.name)
        .sort(),
    ).toEqual(['deck', 'pi']);
    expect(deck.sock.closed).toEqual([4410]);
    expect(nodeProblems(mdb.repos.nodes.get(deck.node.id)!, { now: nowMs }).map((p) => p.code)).toEqual([
      'unreachable',
    ]);
  });

  it("the master's in-process node is never closed by the sweep", async () => {
    const local = await connect('master', { in_process: true });
    nowMs += 10 * 60_000;
    svc.sweep();
    expect(local.sock.closed).toEqual([]);
    expect(svc.connected(local.node.id)).toBe(true);
  });
});
