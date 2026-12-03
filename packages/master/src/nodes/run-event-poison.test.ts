// A transcript batch the master cannot store must not take the node channel down (VM-630): before, the throw closed
// the socket with 4400, the node replayed the same entry on every reconnect and each drop ended its runs as lost.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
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

let mdb: MasterDatabase;
let svc: NodeService;
const errors: unknown[] = [];
let ingest: (nodeId: string, runId: string, entries: readonly { seq: number }[]) => number;

beforeEach(() => {
  mdb = memoryDb();
  errors.length = 0;
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    transcripts: { ingest: (n, r, e) => ingest(n, r, e) },
    onError: (err) => errors.push(err),
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

const entry = (seq: number) => ({ seq, at: '2026-12-03T12:56:00.000Z', line: `l${seq}`, events: [] });

describe('run.event with a poison batch (VM-630)', () => {
  it('acks the batch, reports the error and keeps the channel open', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'amd64' });
    await flush();
    ingest = () => {
      throw new SyntaxError("Expected ',' or '}' after property value in JSON at position 947");
    };
    sock.emit({ type: 'run.event', run_id: '01M8XVR0ENRF09YZW95BXD8277', entries: [entry(7), entry(8)] });
    await flush();
    expect(sock.closed).toEqual([]);
    expect(sock.sent).toContainEqual({ type: 'run.ack', run_id: '01M8XVR0ENRF09YZW95BXD8277', seq: 8 });
    expect(errors).toHaveLength(1);
    // The channel still works: the next batch is stored and acknowledged as usual.
    ingest = (_n, _r, e) => Math.max(...e.map((x) => x.seq));
    sock.emit({ type: 'run.event', run_id: '01M8XVR0ENRF09YZW95BXD8277', entries: [entry(9)] });
    await flush();
    expect(sock.sent).toContainEqual({ type: 'run.ack', run_id: '01M8XVR0ENRF09YZW95BXD8277', seq: 9 });
    expect(sock.closed).toEqual([]);
  });

  it('any other failing message still closes the channel, with one health item per node however often it repeats', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    svc.runReports = {
      status: () => {
        throw new Error('boom');
      },
      exit: () => undefined,
      lost: () => undefined,
    };
    for (let i = 0; i < 3; i++) {
      const sock = new FakeSocket();
      svc.attach(node.id, sock);
      sock.emit({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.4.0', arch: 'amd64' });
      await flush();
      sock.emit({
        type: 'run.status',
        run_id: '01M8XVR0ENRF09YZW95BXD8277',
        status: 'running',
        at: '2026-12-03T12:56:00.000Z',
        image: null,
      });
      await flush();
      expect(sock.closed).toEqual([4400]);
      expect(sock.sent.some((m) => m.type === 'error')).toBe(false); // not a bad message: an internal error
    }
    const items = mdb.repos.inbox.list({ status: 'open', type: 'health' });
    expect(items.map((i) => i.dedup_key)).toEqual([`node-channel-error:${node.id}`]);
    expect(items[0]!.context).toContain('boom');
  });
});
