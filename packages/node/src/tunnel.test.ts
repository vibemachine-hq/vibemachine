// Node tunnel handler (task 158): stream limit, unknown targets, idle timeout, abort on disconnect; followed container
// logs (task 258).
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import {
  TUNNEL_CHUNK,
  TUNNEL_MAX_STREAMS,
  TUNNEL_WINDOW,
  type LogsOpenMessage,
  type NodeToMasterMessage,
  type TunnelOpenMessage,
} from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { TunnelHandler } from './tunnel.js';

const open = (id: string): TunnelOpenMessage => ({
  type: 'tunnel.open',
  stream_id: id,
  run_id: '01JRUN00000000000000000000',
  port: 3000,
  kind: 'http',
  method: 'GET',
  path: '/',
  headers: [],
});

describe('TunnelHandler', () => {
  it(`refuses more than ${TUNNEL_MAX_STREAMS} streams and reports unknown targets`, async () => {
    const sent: NodeToMasterMessage[] = [];
    const never = new Promise<never>(() => undefined);
    const h = new TunnelHandler({ resolve: () => never, send: (m) => sent.push(m) });
    for (let i = 0; i < TUNNEL_MAX_STREAMS; i++) h.handle(open(`s${i}`));
    expect(h.size).toBe(TUNNEL_MAX_STREAMS);
    h.handle(open('one-too-many'));
    expect(sent).toEqual([expect.objectContaining({ type: 'tunnel.error', stream_id: 'one-too-many', code: 'limit' })]);
    h.closeAll();
    expect(h.size).toBe(0);

    const missing = new TunnelHandler({
      resolve: () => Promise.reject(new Error('no container')),
      send: (m) => sent.push(m),
    });
    missing.handle(open('x'));
    await new Promise((r) => setImmediate(r));
    expect(sent.at(-1)).toEqual({ type: 'tunnel.error', stream_id: 'x', code: 'not_found', message: 'no container' });
    expect(missing.size).toBe(0);
  });

  it('aborts idle streams', async () => {
    const sent: NodeToMasterMessage[] = [];
    const h = new TunnelHandler({ resolve: () => new Promise(() => undefined), send: (m) => sent.push(m), idleMs: 20 });
    h.handle(open('idle'));
    await new Promise((r) => setTimeout(r, 60));
    expect(sent).toEqual([expect.objectContaining({ type: 'tunnel.error', stream_id: 'idle', code: 'timeout' })]);
    expect(h.size).toBe(0);
  });
});

const logsOpen = (id: string, container = 'c1'): LogsOpenMessage => ({
  type: 'logs.open',
  stream_id: id,
  container,
  tail: 10,
});
const tick = () => new Promise((r) => setImmediate(r));

describe('TunnelHandler target headers (task 361)', () => {
  it('adds the resolver headers to HTTP requests and WebSocket upgrades, over the client headers', async () => {
    const port = await freeTestPort();
    const got: Record<string, string | string[] | undefined>[] = [];
    const server = createServer((req, res) => {
      got.push(req.headers);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    try {
      const sent: NodeToMasterMessage[] = [];
      const wsHeaders: Record<string, string>[] = [];
      const h = new TunnelHandler({
        resolve: async () => ({ host: '127.0.0.1', port, headers: { 'x-vibem-browser-token': 'secret' } }),
        send: (m) => sent.push(m),
        webSocket: (_url, _protocols, headers) => {
          wsHeaders.push(headers);
          throw new Error('no ws in this test');
        },
      });
      h.handle({ ...open('A'), headers: [['x-vibem-browser-token', 'forged']] });
      h.handle({ type: 'tunnel.end', stream_id: 'A' });
      for (let i = 0; i < 50 && !sent.some((m) => m.type === 'tunnel.end'); i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(got[0]?.['x-vibem-browser-token']).toBe('secret');
      h.handle({ ...open('B'), kind: 'ws', headers: [['x-vibem-browser-token', 'forged']] });
      await tick();
      expect(wsHeaders[0]?.['x-vibem-browser-token']).toBe('secret');
    } finally {
      server.close();
    }
  });
});

describe('TunnelHandler log follow (task 258)', () => {
  it('relays a followed log under the credit window and ends with the container', async () => {
    const sent: NodeToMasterMessage[] = [];
    const log = new PassThrough();
    const opened: LogsOpenMessage[] = [];
    const h = new TunnelHandler({
      resolve: () => Promise.reject(new Error('unused')),
      send: (m) => sent.push(m),
      idleMs: 20,
      logs: (msg) => {
        opened.push(msg);
        return Promise.resolve(log);
      },
    });
    h.handle(logsOpen('L'));
    await tick();
    expect(opened).toEqual([logsOpen('L')]);
    expect(sent).toEqual([{ type: 'tunnel.response', stream_id: 'L', status: 200, headers: [] }]);
    log.write('hello\n');
    await tick();
    expect(sent.at(-1)).toEqual({
      type: 'tunnel.data',
      stream_id: 'L',
      data: Buffer.from('hello\n').toString('base64'),
    });
    // A quiet container is no idle stream.
    await new Promise((r) => setTimeout(r, 60));
    expect(h.size).toBe(1);

    // More than a window without credit pauses the Docker stream; an ack resumes it.
    log.write(Buffer.alloc(TUNNEL_WINDOW + TUNNEL_CHUNK, 120));
    await tick();
    expect(log.isPaused()).toBe(true);
    const relayed = () =>
      sent
        .filter((m) => m.type === 'tunnel.data')
        .reduce((n, m) => n + Buffer.from((m as { data: string }).data, 'base64').length, 0);
    const before = relayed();
    h.handle({ type: 'tunnel.ack', stream_id: 'L', bytes: before });
    expect(log.isPaused()).toBe(false);
    log.end('bye\n');
    await tick();
    expect(sent.at(-1)).toEqual({ type: 'tunnel.end', stream_id: 'L' });
    expect(relayed()).toBe(6 + TUNNEL_WINDOW + TUNNEL_CHUNK + 4);
    expect(h.size).toBe(0);
  });

  it('stops following when the master aborts, passes error codes and refuses without a follower', async () => {
    const sent: NodeToMasterMessage[] = [];
    const log = new PassThrough();
    const h = new TunnelHandler({
      resolve: () => Promise.reject(new Error('unused')),
      send: (m) => sent.push(m),
      logs: (msg) =>
        msg.container === 'c1'
          ? Promise.resolve(log)
          : Promise.reject(Object.assign(new Error(`container ${msg.container} not found`), { code: 'not_found' })),
    });
    h.handle(logsOpen('L'));
    await tick();
    h.handle({ type: 'tunnel.error', stream_id: 'L', code: 'aborted', message: 'client closed' });
    expect(log.destroyed).toBe(true);
    expect(h.size).toBe(0);

    h.handle(logsOpen('M', 'nope'));
    await tick();
    expect(sent.at(-1)).toMatchObject({ type: 'tunnel.error', stream_id: 'M', code: 'not_found' });

    const none = new TunnelHandler({ resolve: () => Promise.reject(new Error('unused')), send: (m) => sent.push(m) });
    none.handle(logsOpen('N'));
    expect(sent.at(-1)).toMatchObject({ type: 'tunnel.error', stream_id: 'N', code: 'unsupported' });
  });
});

describe('TunnelHandler WebSocket close codes (task 166)', () => {
  /** Throws like undici's WHATWG WebSocket for codes a client may not send. */
  function strictWs(closed: number[]) {
    return {
      binaryType: 'blob' as BinaryType,
      onopen: null as (() => void) | null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: () => undefined,
      close(code?: number) {
        if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
          throw new DOMException('invalid code', 'InvalidAccessError');
        }
        closed.push(code ?? 1000);
      },
    };
  }

  it("a client's going-away code (1001) closes the target with 1000 instead of crashing the node", async () => {
    const closed: number[] = [];
    const sent: NodeToMasterMessage[] = [];
    const ws = strictWs(closed);
    const h = new TunnelHandler({
      resolve: () => Promise.resolve({ host: '127.0.0.1', port: 9222 }),
      send: (m) => sent.push(m),
      webSocket: () => ws as never,
    });
    h.handle({ ...open('W'), kind: 'ws', headers: [] });
    await new Promise((r) => setTimeout(r, 10));
    ws.onopen?.();
    expect(() => h.handle({ type: 'tunnel.end', stream_id: 'W', code: 1001 })).not.toThrow();
    expect(closed).toEqual([1000]);
    expect(h.size).toBe(0);
    // 4000-range codes pass through; aborting (channel gone) closes with 1000.
    const ws2 = strictWs(closed);
    const h2 = new TunnelHandler({
      resolve: () => Promise.resolve({ host: '127.0.0.1', port: 9222 }),
      send: () => undefined,
      webSocket: () => ws2 as never,
    });
    h2.handle({ ...open('X'), kind: 'ws', headers: [] });
    h2.handle({ ...open('Y'), kind: 'ws', headers: [] });
    await new Promise((r) => setTimeout(r, 10));
    h2.handle({ type: 'tunnel.end', stream_id: 'X', code: 4001 });
    h2.closeAll();
    expect(closed).toEqual([1000, 4001, 1000]);
  });
});
