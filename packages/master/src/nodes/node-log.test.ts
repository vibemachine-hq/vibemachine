// The node agents' own logs on the master (task VM-470): the redacted, pruned buffer and the node channel messages
// (hello/heartbeat `log`, also on a refused hello; the live follow with `logs.open` `source: node`).
import { PassThrough } from 'node:stream';
import { NODE_LOG_KEEP_LINES, PROTOCOL_VERSION, Redactor, type NodeLogLine } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { memoryDb } from '../../test/db.js';
import { NodeLogService } from './node-log.js';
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

const T0 = Date.parse('2026-12-02T10:00:00.000Z');
let clock = T0;
let mdb: MasterDatabase;
let logs: NodeLogService;
let svc: NodeService;
const redactor = new Redactor();
redactor.addSecret('vault-secret-value');

const line = (seq: number, text: string, level: NodeLogLine['level'] = 'info'): NodeLogLine => ({
  seq,
  at: new Date(T0 + seq * 1000).toISOString(),
  level,
  text,
});

beforeEach(() => {
  clock = T0;
  mdb = memoryDb();
  logs = new NodeLogService({
    repo: mdb.repos.nodeLogs,
    redact: (t) => redactor.redactString(t),
    now: () => clock,
  });
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    nodeLogs: logs,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('NodeLogService (redacted buffer)', () => {
  it('stores each (boot, seq) once, redacted; a new process starts over', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    expect(logs.ingest(node.id, { boot: 'a', lines: [line(1, 'one'), line(2, 'token vault-secret-value')] })).toBe(2);
    // The hello after a reconnect re-sends the whole buffer: only the new line is stored.
    expect(logs.ingest(node.id, { boot: 'a', lines: [line(1, 'one'), line(2, 'x'), line(3, 'three')] })).toBe(1);
    // A restarted node (new boot) begins at seq 1 again.
    expect(logs.ingest(node.id, { boot: 'b', lines: [line(1, 'Bearer abcdefghijklmnop restarted')] })).toBe(1);
    // A late heartbeat of the old process: its known lines are skipped, a new one is kept.
    expect(logs.ingest(node.id, { boot: 'a', lines: [line(3, 'three'), line(4, 'four')] })).toBe(1);
    expect(logs.list(node.id).map((l) => [l.seq, l.text])).toEqual([
      [1, 'one'],
      [2, 'token [REDACTED]'],
      [3, 'three'],
      [1, 'Bearer [REDACTED] restarted'],
      [4, 'four'],
    ]);
    expect(logs.receivedAt(node.id)).toBe(new Date(T0).toISOString());
  });

  it('keeps the last 500 lines and 24 h per node; tail and level filter the list', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const other = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    logs.ingest(other.id, { boot: 'o', lines: [line(1, 'other node')] });
    for (let batch = 0; batch < 3; batch++) {
      const lines = Array.from({ length: 200 }, (_, i) => {
        const seq = batch * 200 + i + 1;
        return line(seq, `line ${seq}`, seq % 50 === 0 ? 'error' : seq % 10 === 0 ? 'warn' : 'info');
      });
      logs.ingest(node.id, { boot: 'a', lines });
    }
    const all = logs.list(node.id, { tail: NODE_LOG_KEEP_LINES });
    expect(all).toHaveLength(NODE_LOG_KEEP_LINES);
    expect(all[0]!.text).toBe('line 101');
    expect(all.at(-1)!.text).toBe('line 600');
    expect(logs.list(node.id).map((l) => l.seq)).toHaveLength(200); // default tail
    expect(logs.list(node.id, { tail: 2, level: 'error' }).map((l) => l.text)).toEqual(['line 550', 'line 600']);
    expect(logs.list(node.id, { tail: 500, level: 'warn' })).toHaveLength(50);
    expect(logs.list(other.id).map((l) => l.text)).toEqual(['other node']);
    // A day later the lines are gone, from the list and on the next ingest from the table.
    clock = T0 + 24 * 3600_000 + 1;
    expect(logs.list(node.id)).toEqual([]);
    expect(logs.receivedAt(node.id)).toBeNull();
    logs.ingest(node.id, { boot: 'a', lines: [line(601, 'fresh')] });
    expect(logs.list(node.id, { tail: 500 }).map((l) => l.text)).toEqual(['fresh']);
  });

  it('a deleted node drops its lines', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    logs.ingest(node.id, { boot: 'a', lines: [line(1, 'one')] });
    mdb.repos.nodes.delete(node.id);
    expect(mdb.repos.nodeLogs.last(node.id)).toBeNull();
  });

  it('redactStream redacts, filters by level and drops malformed lines', async () => {
    const src = new PassThrough();
    const out = logs.redactStream(src, 'warn');
    const chunks: string[] = [];
    out.on('data', (c: Buffer) => chunks.push(String(c)));
    const json = (l: NodeLogLine) => JSON.stringify(l);
    src.write(`${json(line(1, 'quiet'))}\n${json(line(2, 'vault-secret-value leaked', 'error'))}\nnot json\n`);
    src.write(json(line(3, 'split', 'warn')).slice(0, 10));
    src.end(`${json(line(3, 'split', 'warn')).slice(10)}\n${JSON.stringify({ seq: 'x' })}\n`);
    await new Promise((r) => out.on('end', r));
    expect(
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as NodeLogLine).text),
    ).toEqual(['[REDACTED] leaked', 'split']);
  });
});

async function hello(nodeId: string, proto: number, extra: object = {}): Promise<FakeSocket> {
  const sock = new FakeSocket();
  svc.attach(nodeId, sock);
  sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64', ...extra });
  await flush();
  return sock;
}

describe('node log on the node channel (protocol 36)', () => {
  it('hello and heartbeat lines are stored; a refused hello still leaves its lines', async () => {
    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'amd64' });
    const old = await hello(node.id, PROTOCOL_VERSION + 3, {
      log: { boot: 'b1', lines: [line(1, 'starting'), line(2, 'master refused: protocol mismatch', 'error')] },
    });
    expect(old.closed).toEqual([4426]);
    expect(logs.list(node.id).map((l) => l.text)).toEqual(['starting', 'master refused: protocol mismatch']);

    const sock = await hello(node.id, PROTOCOL_VERSION, {
      capabilities: { node_log: true },
      log: { boot: 'b2', lines: [line(1, 'updated')] },
    });
    expect(sock.sent.some((m) => m.type === 'welcome')).toBe(true);
    sock.emit({
      type: 'heartbeat',
      heartbeat: { at: new Date(T0).toISOString() },
      log: { boot: 'b2', lines: [line(2, 'vault-secret-value in a line', 'warn')] },
    });
    await flush();
    expect(sock.closed).toEqual([]);
    expect(logs.list(node.id).map((l) => l.text)).toEqual([
      'starting',
      'master refused: protocol mismatch',
      'updated',
      '[REDACTED] in a line',
    ]);
    expect(svc.nodeLogUnavailable(node.id)).toBeNull();
  });

  it('live follow only for a connected node with the node_log capability', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    expect(svc.nodeLogUnavailable(node.id)).toBe('the node is not connected');
    await expect(svc.followNodeLog(node.id, 10)).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'node_unavailable' },
    });
    // A node without the `node_log` capability (N-1 of protocol 37 has the protocol, not necessarily the capability):
    // connected, but no live log.
    await hello(node.id, PROTOCOL_VERSION - 1);
    expect(svc.nodeLogUnavailable(node.id)).toMatch(new RegExp(`protocol ${PROTOCOL_VERSION - 1} without a live log`));
    const err = await svc.followNodeLog(node.id, 10).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).details).toEqual({ reason: 'node_outdated' });
  });

  it('follow sends logs.open with source node and relays the node stream', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = await hello(node.id, PROTOCOL_VERSION, { capabilities: { node_log: true } });
    const pending = svc.followNodeLog(node.id, 25);
    await flush();
    const open = sock.sent.find((m) => m.type === 'logs.open')!;
    expect(open).toMatchObject({ type: 'logs.open', source: 'node', tail: 25, container: 'vibem-node' });
    const id = String(open.stream_id);
    sock.emit({ type: 'tunnel.response', stream_id: id, status: 200, headers: [] });
    const body = logs.redactStream(await pending);
    const got: string[] = [];
    body.on('data', (c: Buffer) => got.push(String(c)));
    const data = `${JSON.stringify(line(7, 'live vault-secret-value'))}\n`;
    sock.emit({ type: 'tunnel.data', stream_id: id, data: Buffer.from(data).toString('base64') });
    await flush();
    expect(got.join('')).toBe(`${JSON.stringify(line(7, 'live [REDACTED]'))}\n`);
    // The client goes away: the node side is stopped.
    body.destroy();
    await flush();
    expect(sock.sent.at(-1)).toMatchObject({ type: 'tunnel.error', stream_id: id, code: 'aborted' });
  });
});
