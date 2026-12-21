import { describe, expect, it } from 'vitest';
import { parseProcTcp, TransferView, type SocketQueues } from './proxy-view.js';

const PROC = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0B00007F:B1F9 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 37796073 1
   1: 040011AC:0C80 030011AC:D2F0 01 0001F400:00000010 01:00000014 00000000     0        0 0 3
   2: 040011AC:0C80 030011AC:D2F1 08 00000000:00000000 00:00000000 00000000     0        0 0 3
`;

describe('parseProcTcp (VM-1716)', () => {
  it('finds a connection by its ports and reads state and queues', () => {
    expect(parseProcTcp(PROC, 0x0c80, 0xd2f0)).toEqual({ state: 'ESTABLISHED', sendQ: 0x1f400, recvQ: 0x10 });
    expect(parseProcTcp(PROC, 0x0c80, 0xd2f1)).toEqual({ state: 'CLOSE-WAIT', sendQ: 0, recvQ: 0 });
    expect(parseProcTcp(PROC, 0x0c80, 1)).toBeUndefined();
  });
});

describe('TransferView (VM-1716)', () => {
  const at = (t: { now: number }) => () => t.now;
  const q =
    (byPort: Record<number, SocketQueues>) =>
    (p: { localPort?: number } | undefined): SocketQueues | undefined =>
      p?.localPort === undefined ? undefined : byPort[p.localPort];

  it('an upstream that stopped: nothing queued towards the client', () => {
    const t = { now: 1000 };
    const v = new TransferView(at(t), q({ 1: { state: 'ESTABLISHED', sendQ: 0, recvQ: 0 } }));
    v.read(44 << 20);
    v.wrote(44 << 20);
    t.now = 31_000;
    expect(
      v.describe(
        'upstream stalled',
        { ports: { localPort: 1, remotePort: 2 }, buffered: 0, needDrain: false },
        { ports: { localPort: 9, remotePort: 443 }, state: 'answer open' },
      ),
    ).toBe(
      'proxy view (upstream stalled): upstream 44.0 MiB read, last read 30.0 s ago, answer open, recv-q unknown; ' +
        "client 44.0 MiB written, last write 30.0 s ago, 0 B in the proxy's buffer, send-q 0 B (ESTABLISHED) — " +
        'nothing is queued towards the client: the upstream stopped sending',
    );
    // Once per transfer.
    expect(v.describe('again', { buffered: 0, needDrain: false }, { state: 'x' })).toBeUndefined();
  });

  it('a complete answer handed on in full: the client closed early, not a stalled upstream (VM-2181)', () => {
    const v = new TransferView(() => 0, q({ 1: { state: 'ESTABLISHED', sendQ: 0, recvQ: 0 } }));
    v.read(20 << 20);
    v.wrote(20 << 20);
    expect(
      v.describe(
        'client gone',
        { ports: { localPort: 1 }, buffered: 0, needDrain: false },
        { state: 'answer complete', complete: true },
      ),
    ).toMatch(
      /answer complete, recv-q unknown; .* — every byte of the complete answer was handed on: the client closed before the end of the response$/,
    );
  });

  it('bytes stuck in the kernel send queue: the client side', () => {
    const v = new TransferView(() => 0, q({ 1: { state: 'ESTABLISHED', sendQ: 2 << 20, recvQ: 0 } }));
    v.read(10);
    v.wrote(10);
    expect(
      v.describe('client gone', { ports: { localPort: 1 }, buffered: 0, needDrain: false }, { state: 'answer open' }),
    ).toMatch(/send-q 2\.0 MiB \(ESTABLISHED\) — the client side is not taking bytes \(client or network\)$/);
  });

  it('spooled bytes not yet written: the proxy holds them', () => {
    const v = new TransferView(
      () => 0,
      () => undefined,
    );
    v.read(5 << 20);
    expect(v.describe('client gone', { buffered: 0, needDrain: false }, { state: 'answer open' })).toMatch(
      /last write never, .* send-q unknown — the proxy holds bytes it has not written$/,
    );
  });
});
