// Node tunnel handler (task 158): stream limit, unknown targets, idle timeout, abort on disconnect.
import { TUNNEL_MAX_STREAMS, type NodeToMasterMessage, type TunnelOpenMessage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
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
