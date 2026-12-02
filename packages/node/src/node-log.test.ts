// The node agent's own log (task VM-470): the redacted rolling buffer, its follow stream and the channel messages.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeToMasterMessage, NODE_LOG_LINE_MAX, type NodeLogLine } from '@vibem/shared';
import { NodeAgent, type WebSocketLike } from './agent.js';
import { NodeLogBuffer } from './node-log.js';

const T0 = Date.parse('2026-12-02T10:00:00.000Z');

describe('NodeLogBuffer', () => {
  it('splits the time prefix, sets levels, numbers lines and keeps the last max', () => {
    const buf = new NodeLogBuffer({ max: 3, now: () => T0, boot: 'b1' });
    buf.push('2026-12-02T09:59:58.123Z state connected');
    buf.push('2026-12-02T09:59:59.000Z heartbeat failed: socket hang up');
    buf.push('plain line without a time\nsecond part');
    buf.push('2026-12-02T10:00:01.000Z disconnected (1006): retry in 2 s');
    const { boot, lines } = buf.batch();
    expect(boot).toBe('b1');
    expect(lines.map((l) => [l.seq, l.level, l.text])).toEqual([
      [3, 'info', 'plain line without a time'],
      [4, 'info', 'second part'],
      [5, 'warn', 'disconnected (1006): retry in 2 s'],
    ]);
    expect(lines[0]!.at).toBe(new Date(T0).toISOString());
    expect(lines[2]!.at).toBe('2026-12-02T10:00:01.000Z');
    expect(buf.batch(4).lines.map((l) => l.seq)).toEqual([5]);
    expect(buf.lastSeq).toBe(5);
  });

  it('redacts token shapes and the node token, and cuts long lines', () => {
    const buf = new NodeLogBuffer({ secrets: ['s3cr3t-node-token-value'] });
    buf.push('join with vbm_abcdefghijklmnopqrstuvwx and s3cr3t-node-token-value');
    buf.push('GITEA_TOKEN=0123456789abcdef pushed');
    buf.push('x'.repeat(NODE_LOG_LINE_MAX + 50));
    const [a, b, c] = buf.batch().lines;
    expect(a!.text).toBe('join with [REDACTED] and [REDACTED]');
    expect(b!.text).toBe('GITEA_TOKEN=[REDACTED] pushed');
    expect(c!.text).toHaveLength(NODE_LOG_LINE_MAX);
    expect(c!.text.endsWith('…')).toBe(true);
  });

  it('follow sends the tail, then new lines as NDJSON, and stops on destroy', async () => {
    const buf = new NodeLogBuffer();
    for (let i = 1; i <= 5; i++) buf.push(`line ${i}`);
    const stream = buf.follow(2);
    const got: NodeLogLine[] = [];
    stream.on('data', (chunk: Buffer) => {
      for (const l of String(chunk).split('\n').filter(Boolean)) got.push(JSON.parse(l) as NodeLogLine);
    });
    buf.push('line 6');
    await new Promise((r) => setImmediate(r));
    expect(got.map((l) => l.text)).toEqual(['line 4', 'line 5', 'line 6']);
    expect(buf.followerCount).toBe(1);
    stream.destroy();
    await new Promise((r) => setImmediate(r));
    expect(buf.followerCount).toBe(0);
    buf.push('line 7');
    expect(got).toHaveLength(3);
  });

  it('ends a follower that stopped reading once it is 1 MB behind', async () => {
    const buf = new NodeLogBuffer();
    const stream = buf.follow(0);
    const closed = new Promise<Error | undefined>((r) => stream.once('error', r));
    for (let i = 0; i < 700; i++) buf.push('y'.repeat(1900));
    expect((await closed)?.message).toMatch(/fell behind/);
    await new Promise((r) => setImmediate(r));
    expect(buf.followerCount).toBe(0);
  });
});

/** A socket the test opens and reads; every sent message must parse as a node → master message. */
class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  readonly sent: Record<string, unknown>[] = [];
  send(data: string): void {
    const msg = JSON.parse(data) as Record<string, unknown>;
    expect(NodeToMasterMessage.safeParse(msg).success).toBe(true);
    this.sent.push(msg);
  }
  close(): void {
    this.readyState = 3;
  }
}

afterEach(() => vi.useRealTimers());

function connected(proto: number) {
  vi.useFakeTimers();
  const socket = new FakeSocket();
  const log = new NodeLogBuffer({ boot: 'boot-1', now: () => T0 });
  log.push('started');
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({ proto: 36, vibem_version: '0.4.0', arch: 'arm64', capabilities: { providers: ['claude'] } }),
    heartbeat: () => ({ cpus: 4 }) as never,
    connect: () => socket,
    nodeLog: log,
  });
  agent.start();
  socket.readyState = 1;
  socket.onopen?.({});
  const deliver = (msg: object) => socket.onmessage?.({ data: JSON.stringify(msg) });
  deliver({
    type: 'welcome',
    node_id: '01JQ0000000000000000000001',
    name: 'pi',
    proto,
    heartbeat_interval_ms: 1000,
    at: new Date(T0).toISOString(),
  });
  return { agent, socket, log, deliver };
}

describe('node log on the node channel (protocol 36)', () => {
  it('hello carries the buffer and the node_log capability; heartbeats carry only new lines', async () => {
    const { agent, socket, log } = connected(36);
    const hello = socket.sent[0] as { type: string; capabilities: Record<string, unknown>; log: { lines: unknown[] } };
    expect(hello.type).toBe('hello');
    expect(hello.capabilities).toEqual({ providers: ['claude'], node_log: true });
    expect(hello.log).toEqual({ boot: 'boot-1', lines: [expect.objectContaining({ seq: 1, text: 'started' })] });
    await vi.advanceTimersByTimeAsync(0);
    const beats = () => socket.sent.filter((m) => m.type === 'heartbeat');
    expect(beats()[0]).not.toHaveProperty('log'); // nothing new since the hello
    log.push('2026-12-02T10:00:05.000Z image pull failed: no space left');
    await vi.advanceTimersByTimeAsync(1000);
    expect(beats().at(-1)!.log).toEqual({
      boot: 'boot-1',
      lines: [
        { seq: 2, at: '2026-12-02T10:00:05.000Z', level: 'error', text: 'image pull failed: no space left' },
      ],
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(beats().at(-1)).not.toHaveProperty('log');
    agent.stop();
  });

  it('an older master (protocol 35) gets no log with heartbeats', async () => {
    const { agent, socket, log } = connected(35);
    log.push('more');
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent.filter((m) => m.type === 'heartbeat' && 'log' in m)).toHaveLength(0);
    agent.stop();
  });

  it('logs.open with source node follows the buffer as a tunnel stream', async () => {
    const { agent, socket, log, deliver } = connected(36);
    deliver({ type: 'logs.open', stream_id: 's1', container: 'vibem-node', tail: 1, source: 'node' });
    await vi.advanceTimersByTimeAsync(0);
    log.push('live line');
    await vi.advanceTimersByTimeAsync(0);
    const stream = socket.sent.filter((m) => m.stream_id === 's1');
    expect(stream[0]).toMatchObject({ type: 'tunnel.response', status: 200 });
    const text = stream
      .filter((m) => m.type === 'tunnel.data')
      .map((m) => Buffer.from(String(m.data), 'base64').toString())
      .join('');
    expect(
      text
        .split('\n')
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as NodeLogLine).text),
    ).toEqual(['started', 'live line']);
    deliver({ type: 'tunnel.error', stream_id: 's1', code: 'aborted', message: 'client closed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.followerCount).toBe(0);
    agent.stop();
  });

  it('a container logs.open without container logs is refused as before', async () => {
    const { agent, socket, deliver } = connected(36);
    deliver({ type: 'logs.open', stream_id: 's2', container: 'abc', tail: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.find((m) => m.stream_id === 's2')).toMatchObject({
      type: 'tunnel.error',
      code: 'unsupported',
      message: 'this node does not follow container logs',
    });
    agent.stop();
  });
});
