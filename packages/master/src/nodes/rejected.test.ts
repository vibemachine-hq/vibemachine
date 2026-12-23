// Node messages that fail the schema (VM-2919): a greeted node keeps its channel, the master logs type and field paths
// without values, and a node whose messages keep being rejected raises one health item that ends when it is fine again.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { issuePath, REJECTED_QUIET_MS, repairMessage, type RejectedNodeMessage } from './rejected.js';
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
  emit(m: unknown): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

const RUN = '01M8XVR0ENRF09YZW95BXD8277';
const AT = '2026-12-23T18:18:05.000Z';
const NOW = Date.parse(AT);
const PRIVATE = 'do-not-log-me';

let mdb: MasterDatabase;
let svc: NodeService;
let now: number;
let node: { id: string };
let log: RejectedNodeMessage[];
let ingested: number[];
let exits: Record<string, unknown>[];

const service = () => {
  const s = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    now: () => now,
    helloTimeoutMs: 60_000,
    transcripts: {
      ingest: (_n, _r, entries) => {
        ingested.push(...entries.map((e) => e.seq));
        return Math.max(...entries.map((e) => e.seq));
      },
    },
    onRejected: (e) => log.push(e),
  });
  s.runReports = { status: () => undefined, exit: (_n, m) => void exits.push({ ...m }), lost: () => undefined };
  return s;
};
const hello = { type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.5.3', arch: 'amd64' };
const connect = () => {
  const sock = new FakeSocket();
  svc.attach(node.id, sock);
  sock.emit(hello);
  return sock;
};
const beat = { type: 'heartbeat', heartbeat: { docker_ok: true } };
const items = (status: 'open' | 'resolved') => mdb.repos.inbox.list({ status, type: 'health' });

beforeEach(() => {
  mdb = memoryDb();
  now = NOW;
  log = [];
  ingested = [];
  exits = [];
  svc = service();
  node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('a greeted node keeps its channel', () => {
  it('logs type and field paths of a rejected message, never values', () => {
    const sock = connect();
    sock.emit({
      type: 'inventory',
      inventory: { collected_at: PRIVATE, containers: [{ labels: { [`${PRIVATE}.key`]: 5 } }] },
    });
    expect(sock.closed).toEqual([]);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ node_id: node.id, node: 'deck', message_type: 'inventory', closed: false });
    const paths = log[0]!.fields.map((f) => f.path);
    expect(paths).toContain('inventory.collected_at');
    expect(paths).toContain('inventory.containers[0].labels.*');
    expect(JSON.stringify([log, sock.sent])).not.toContain(PRIVATE);
    // The same again within a minute is counted, not logged.
    sock.emit({ type: 'inventory', inventory: { collected_at: PRIVATE, containers: [{ labels: { x: 5 } }] } });
    expect(log).toHaveLength(1);
    now += 60_000;
    sock.emit({ type: 'inventory', inventory: { collected_at: PRIVATE } });
    expect(log[1]).toMatchObject({ repeated: 1 });
  });

  it('records the valid fields of a heartbeat and answers it', () => {
    const sock = connect();
    sock.emit({ type: 'heartbeat', heartbeat: { docker_ok: true, cpu: 'hot' }, log: 5 });
    expect(sock.sent.some((m) => m.type === 'heartbeat.ack')).toBe(true);
    const stored = mdb.repos.nodes.get(node.id)!.last_heartbeat!;
    expect(stored.docker_ok).toBe(true);
    expect(stored.cpu).toBeUndefined();
  });

  it('stores the valid transcript entries and confirms the whole batch', () => {
    const sock = connect();
    const entry = (seq: number, at = AT) => ({ seq, at, line: 'l', events: [] });
    sock.emit({ type: 'run.event', run_id: RUN, entries: [entry(7), entry(8, 'never')] });
    expect(ingested).toEqual([7]);
    expect(sock.sent).toContainEqual({ type: 'run.ack', run_id: RUN, seq: 8 });
    sock.emit({ type: 'run.event', run_id: RUN, entries: [entry(9, 'never')] });
    expect(sock.sent).toContainEqual({ type: 'run.ack', run_id: RUN, seq: 9 });
  });

  it('ends the run of an invalid run.exit', () => {
    const sock = connect();
    sock.emit({
      type: 'run.exit',
      run_id: RUN,
      outcome: 'succeeded',
      reason: 'r'.repeat(3000),
      exit_code: 'zero',
      oom: false,
      killed: false,
      at: AT,
      branches: { ws: 'b'.repeat(300) },
    });
    expect(sock.closed).toEqual([]);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ run_id: RUN, outcome: 'succeeded', exit_code: null, at: AT });
    expect(exits[0]!.reason).toHaveLength(2000);
    // A cut branch name would be another branch.
    expect(exits[0]).not.toHaveProperty('branches');
  });

  it('answers a request it cannot read', () => {
    const sock = connect();
    sock.emit({ type: 'secrets.request', request_id: 'q1', run_id: 'nope' });
    sock.emit({ type: 'attachment.fetch', request_id: 'q2', run_id: 'nope', artifact_id: 'nope' });
    expect(sock.sent).toContainEqual(expect.objectContaining({ type: 'secrets.result', request_id: 'q1', ok: false }));
    expect(sock.sent).toContainEqual(expect.objectContaining({ type: 'attachment.end', request_id: 'q2', ok: false }));
    expect(sock.closed).toEqual([]);
  });

  it('still closes for what is no message of the protocol', () => {
    for (const bad of ['text', { type: PRIVATE }, { ...hello, proto: 'x' }]) {
      const sock = connect();
      sock.emit(bad);
      expect(sock.closed).toEqual([4400]);
    }
    expect(log.map((e) => e.message_type)).toEqual(['unknown', 'unknown', 'hello']);
    expect(JSON.stringify(log)).not.toContain(PRIVATE);
  });
});

describe('repairMessage', () => {
  it('turns an unreadable answer into a failed one and keeps a readable error', () => {
    const base = { type: 'command.result', request_id: 'q1' };
    expect(repairMessage({ ...base, ok: true, result: [] }, NOW)).toMatchObject({
      message: { ok: false, error: { code: 'bad_message' } },
    });
    const long = repairMessage({ ...base, ok: false, error: { code: 'failed', message: 'm'.repeat(5000) } }, NOW);
    expect(long).toMatchObject({ message: { ok: false, error: { code: 'failed', message: 'm'.repeat(2000) } } });
  });

  it('confirms unusable watchdog events and fails the stream of a broken tunnel message', () => {
    expect(repairMessage({ type: 'watchdog.events', events: [{ id: 'w1' }, { id: 5 }] }, NOW)).toEqual({
      kind: 'drop',
      ack: ['w1'],
    });
    expect(repairMessage({ type: 'tunnel.data', stream_id: 's1', data: 5 }, NOW)).toEqual({
      kind: 'fail_stream',
      stream_id: 's1',
    });
  });

  it('names no node data in a path', () => {
    expect(issuePath(['inventory', 'images', 3, 'labels', 'com.example/x y'])).toBe('inventory.images[3].labels.*');
    expect(issuePath([])).toBe('(message)');
  });
});

describe('health item', () => {
  it('one item for a node dropped again and again, resolved once it stays connected', () => {
    for (let i = 0; i < 6; i++) {
      const sock = new FakeSocket();
      svc.attach(node.id, sock);
      sock.emit({ ...hello, arch: 5 });
      expect(sock.closed).toEqual([4400]);
      expect(items('open')).toHaveLength(i < 2 ? 0 : 1);
      now += 30_000;
    }
    const [item] = items('open');
    expect(item).toMatchObject({ dedup_key: `node-message-rejected:${node.id}`, node_id: node.id, urgency: 'urgent' });
    expect(item!.title).toContain('"hello"');
    expect(item!.context).toContain('`arch`');

    const sock = connect();
    sock.emit(beat);
    now += REJECTED_QUIET_MS - 1000;
    sock.emit(beat);
    expect(items('open')).toHaveLength(1);
    now += 1000;
    sock.emit(beat);
    expect(items('open')).toHaveLength(0);
    expect(items('resolved')).toHaveLength(1);
  });

  it('also for a node that stays connected; a restarted master resolves it', () => {
    const sock = connect();
    for (let i = 0; i < 3; i++) {
      sock.emit({ type: 'inventory', inventory: 'none' });
      now += 60_000;
    }
    expect(items('open')).toMatchObject([{ urgency: 'normal' }]);
    svc.stop();
    svc = service();
    const again = connect();
    now += REJECTED_QUIET_MS;
    again.emit(beat);
    expect(items('open')).toHaveLength(0);
  });

  it('none for single rejections far apart', () => {
    const sock = connect();
    for (let i = 0; i < 5; i++) {
      sock.emit({ type: 'inventory', inventory: 'none' });
      now += REJECTED_QUIET_MS;
    }
    expect(items('open')).toHaveLength(0);
  });
});
