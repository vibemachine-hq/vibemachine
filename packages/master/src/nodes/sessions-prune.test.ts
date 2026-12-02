/** Task VM-7: `sessions.prune` goes to a connected node of protocol ≥ 31 in batches; others answer nothing. */
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeService, SESSIONS_PRUNE_PROTOCOL, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  private msg: ((d: unknown) => void)[] = [];
  ok = true;
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'sessions.prune') {
      const sessions = m.sessions as { run_id: string }[];
      const reply = this.ok
        ? {
            type: 'command.result',
            request_id: m.request_id,
            ok: true,
            result: { pruned: sessions.map((s) => s.run_id), files: 1, errors: [] },
          }
        : { type: 'command.result', request_id: m.request_id, ok: false, error: { code: 'failed', message: 'disk' } };
      queueMicrotask(() => this.emit(reply));
    }
  }
  close(): void {}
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
const session = (i: number) => ({
  run_id: `01KAAAAAAAAAAAAAAAAAAA${String(i).padStart(4, '0')}`,
  account_id: '01KBBBBBBBBBBBBBBBBBBBBBB1',
  provider: 'claude' as const,
  session_id: `s-${i}`,
});

let mdb: MasterDatabase;
let svc: NodeService;
beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

async function connect(proto: number, name = 'pi') {
  const node = mdb.repos.nodes.create({ name, arch: 'arm64' });
  const sock = new FakeSocket();
  svc.attach(node.id, sock);
  sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  await flush();
  return { node, sock };
}

describe('NodeService.pruneSessions (task VM-7)', () => {
  it('sends the sessions in batches of 200 and returns the runs the node pruned', async () => {
    expect(SESSIONS_PRUNE_PROTOCOL).toBe(31);
    // The oldest node the master still accepts (N-1).
    const { node, sock } = await connect(PROTOCOL_VERSION - 1);
    const all = Array.from({ length: 250 }, (_, i) => session(i));
    const pruned = await svc.pruneSessions(node.id, all);
    expect(pruned).toHaveLength(250);
    const msgs = sock.sent.filter((m) => m.type === 'sessions.prune');
    expect(msgs.map((m) => (m.sessions as unknown[]).length)).toEqual([200, 50]);
    expect((msgs[0]!.sessions as unknown[])[0]).toEqual(session(0));
  });

  it('answers nothing for an offline or older node and throws on a node error', async () => {
    const offline = mdb.repos.nodes.create({ name: 'off', arch: 'arm64' });
    expect(await svc.pruneSessions(offline.id, [session(1)])).toEqual([]);
    // An older node is refused at hello (N-1 only); none reach `pruneSessions`, which then answers nothing.
    const { node, sock } = await connect(SESSIONS_PRUNE_PROTOCOL - 1);
    expect(await svc.pruneSessions(node.id, [session(1)])).toEqual([]);
    expect(sock.sent.some((m) => m.type === 'sessions.prune')).toBe(false);
    const current = await connect(PROTOCOL_VERSION, 'deck');
    current.sock.ok = false;
    await expect(svc.pruneSessions(current.node.id, [session(1)])).rejects.toThrow('disk');
  });
});
