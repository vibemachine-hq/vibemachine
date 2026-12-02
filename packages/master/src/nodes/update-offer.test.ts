// The protocol-independent update path (task VM-448): a node refused for its protocol is remembered, and an update
// offer the owner started rides on the `protocol_mismatch` error before the 4426 close — only over a secure channel.
import { NODE_WS_CLOSE, PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: number[] = [];
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number): void {
    this.closed.push(code ?? 0);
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

const OFFER = {
  v: 1,
  image: 'reg.example/vibemachine/vibemachine:0.4.0-amd64',
  registry: 'reg.example',
  username: 'pull',
  password: 'pw',
  run_image: 'reg.example/vibemachine/vibemachine-run:prod-b-amd64',
  run_image_local: 'vibemachine-run:prod-b',
};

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

async function hello(nodeId: string, proto: number, secure = true, caps: Record<string, unknown> = {}) {
  const sock = new FakeSocket();
  svc.attach(nodeId, sock, { secure });
  sock.emit({
    type: 'hello',
    proto,
    vibem_version: proto === PROTOCOL_VERSION ? '0.4.0' : '0.3.9',
    build_commit: 'aaaaaaaa',
    arch: 'x64',
    capabilities: caps,
  });
  await flush();
  return sock;
}

describe('update offer on a protocol mismatch (task VM-448)', () => {
  it('remembers the mismatch until a compatible hello, and cordons the node', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const sock = await hello(node.id, 30);
    expect(sock.closed).toEqual([NODE_WS_CLOSE.protocolMismatch]);
    expect(sock.sent.find((m) => m.type === 'error')).toMatchObject({ code: 'protocol_mismatch' });
    expect(sock.sent.find((m) => m.type === 'error')?.update).toBeUndefined();
    expect(svc.mismatchOf(node.id)).toMatchObject({
      proto: 30,
      vibem_version: '0.3.9',
      commit: 'aaaaaaaa',
      arch: 'amd64',
    });
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('cordoned');
    expect(svc.helloAt(node.id)).toBeNull();
    await hello(node.id, PROTOCOL_VERSION);
    expect(svc.mismatchOf(node.id)).toBeNull();
    expect(svc.helloAt(node.id)).not.toBeNull();
  });

  it('puts the pending offer on the next refused hello, once', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    await hello(node.id, 30);
    const delivered = svc.offerUpdate(node.id, OFFER);
    const sock = await hello(node.id, 30);
    await expect(delivered).resolves.toBeUndefined();
    const error = sock.sent.find((m) => m.type === 'error');
    expect(error).toMatchObject({ code: 'protocol_mismatch', update: OFFER });
    expect(String(error?.message)).toContain('updating the node to');
    const again = await hello(node.id, 30);
    expect(again.sent.find((m) => m.type === 'error')?.update).toBeUndefined();
  });

  it('never sends credentials over plain ws:// and drops withdrawn offers', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const insecure = svc.offerUpdate(node.id, OFFER).catch((err: Error) => err.message);
    const sock = await hello(node.id, 30, false);
    expect(await insecure).toMatch(/plain ws/);
    expect(sock.sent.find((m) => m.type === 'error')?.update).toBeUndefined();
    const withdrawn = svc.offerUpdate(node.id, OFFER);
    svc.withdrawOffer(node.id, 'cancelled');
    await expect(withdrawn).rejects.toThrow('cancelled');
    expect((await hello(node.id, 30)).sent.find((m) => m.type === 'error')?.update).toBeUndefined();
  });

  it('knows the in-process node from its hello', async () => {
    const node = mdb.repos.nodes.create({ name: 'master', arch: 'amd64' });
    await hello(node.id, PROTOCOL_VERSION, true, { in_process: true });
    expect(svc.inProcess(node.id)).toBe(true);
  });
});
