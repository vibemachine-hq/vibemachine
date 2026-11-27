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
