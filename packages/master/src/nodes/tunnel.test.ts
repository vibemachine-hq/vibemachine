// Master side of the tunnel: a request whose body is still arriving when the stream ends (VM-2338);
// a WebSocket whose target speaks first (VM-2356).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNNEL_WINDOW, type MasterToNodeMessage } from '@vibem/shared';
import { TUNNEL_RESPONSE_TIMEOUT_MS, TunnelClient } from './tunnel.js';

/** What would end a process without handlers: rejections and stream errors nobody listens to. */
let fatal: string[];
const saved: [event: 'unhandledRejection' | 'uncaughtException', listeners: ((...a: never[]) => void)[]][] = [];
const onFatal = (err: unknown) => void fatal.push(String((err as Error)?.message ?? err));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fatal = [];
  for (const event of ['unhandledRejection', 'uncaughtException'] as const) {
    saved.push([event, process.listeners(event as 'uncaughtException') as never]);
    process.removeAllListeners(event);
    process.on(event, onFatal);
  }
});
afterEach(() => {
  vi.useRealTimers();
  for (const [event, listeners] of saved.splice(0)) {
    process.off(event, onFatal);
    for (const l of listeners) process.on(event, l as never);
  }
});

// Unhandled rejections are reported after the microtasks of a macrotask.
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
const REQ = { runId: 'r', port: 8000, method: 'POST', path: '/upload', headers: [] as [string, string][] };

/** A client whose node records messages; `ack` grants credit at once; `answer` replies 200 to the end of the body. */
function setup(opts: { ack?: boolean; answer?: boolean } = {}) {
  const sent: MasterToNodeMessage[] = [];
  const client: TunnelClient = new TunnelClient((msg) => {
    sent.push(msg);
    if (msg.type === 'tunnel.data' && opts.ack) {
      client.handle({ type: 'tunnel.ack', stream_id: msg.stream_id, bytes: Buffer.from(msg.data, 'base64').length });
    } else if (msg.type === 'tunnel.end' && opts.answer) {
      queueMicrotask(() =>
        client.handle({ type: 'tunnel.response', stream_id: msg.stream_id, status: 200, headers: [] }),
      );
    }
  });
  const id = () => (sent[0] as { stream_id: string }).stream_id;
  return { client, sent, id, count: (type: string) => sent.filter((m) => m.type === type).length };
}

/** A body fed by the test; `ended` tells whether its reader read it to the end. */
function feed() {
  const chunks: (Buffer | null)[] = [];
  let wake: (() => void) | undefined;
  const state = { ended: false };
  const push = (c: Buffer | null) => {
    chunks.push(c);
    wake?.();
  };
  async function* body() {
    for (;;) {
      while (chunks.length === 0) await new Promise<void>((r) => (wake = r));
      const c = chunks.shift()!;
      if (c === null) break;
      yield c;
    }
    state.ended = true;
  }
  return { body: body(), push, state };
}
const outcome = (p: Promise<{ status: number }>) =>
  p.then(
    (r) => r.status,
    (err: { statusCode?: number }) => err.statusCode,
  );

describe('TunnelClient.http with a body that is still arriving', () => {
  it.each([
    [
      'the target refuses',
      502,
      (c: TunnelClient, id: string) => c.handle({ type: 'tunnel.error', stream_id: id, code: 'refused', message: 'x' }),
    ],
    [
      'the stream ends without an answer',
      502,
      (c: TunnelClient, id: string) => c.handle({ type: 'tunnel.end', stream_id: id }),
    ],
    ['the node disconnects', 503, (c: TunnelClient) => c.closeAll()],
  ] as const)('%s: the request fails at once with %i, the rest is read and dropped', async (_n, status, end) => {
    const t = setup({ ack: true });
    const f = feed();
    const res = outcome(t.client.http(REQ, f.body));
    f.push(Buffer.from('half'));
    await settle();
    end(t.client, t.id());
    expect(await res).toBe(status);
    f.push(Buffer.from('half'));
    f.push(null);
    await settle();
    expect(f.state.ended).toBe(true);
    expect(t.count('tunnel.data')).toBe(1);
    expect(t.count('tunnel.end')).toBe(0);
    expect(t.client.size).toBe(0);
    expect(fatal).toEqual([]);
  });

  it('an upload may take longer than the time to answer, as long as it goes on', async () => {
    const t = setup({ ack: true, answer: true });
    const f = feed();
    const res = outcome(t.client.http(REQ, f.body));
    for (let i = 0; i < 4; i++) {
      f.push(Buffer.from('part'));
      await settle();
      await vi.advanceTimersByTimeAsync(TUNNEL_RESPONSE_TIMEOUT_MS - 1000);
    }
    f.push(null);
    expect(await res).toBe(200);
    expect(fatal).toEqual([]);
  });

  it('a stalled upload and a target that never answers a whole one: 504', async () => {
    for (const whole of [false, true]) {
      const t = setup({ ack: true });
      const f = feed();
      const res = outcome(t.client.http(REQ, f.body));
      f.push(Buffer.from('half'));
      if (whole) f.push(null);
      await settle();
      await vi.advanceTimersByTimeAsync(TUNNEL_RESPONSE_TIMEOUT_MS + 1);
      expect(await res).toBe(504);
      expect(t.count('tunnel.error')).toBe(1);
      await settle();
    }
    expect(fatal).toEqual([]);
  });

  it('a target that answers early and ends: the answer passes, a relay waiting for credit goes on', async () => {
    const t = setup();
    const f = feed();
    const res = t.client.http(REQ, f.body);
    f.push(Buffer.alloc(TUNNEL_WINDOW * 2));
    f.push(null);
    await settle();
    t.client.handle({ type: 'tunnel.response', stream_id: t.id(), status: 413, headers: [] });
    expect((await res).status).toBe(413);
    expect(f.state.ended).toBe(false);
    t.client.handle({ type: 'tunnel.end', stream_id: t.id() });
    await settle();
    expect(f.state.ended).toBe(true);
    expect(fatal).toEqual([]);
  });

  it('a stream that fails right after its answer: the consumer of the body sees the error', async () => {
    const t = setup();
    const res = t.client.http(REQ);
    t.client.handle({ type: 'tunnel.response', stream_id: t.id(), status: 200, headers: [] });
    t.client.handle({ type: 'tunnel.error', stream_id: t.id(), code: 'aborted', message: 'reset' });
    const { body } = await res;
    await settle();
    await expect(body.toArray()).rejects.toThrow('reset');
    expect(fatal).toEqual([]);
  });
});

describe('TunnelClient.ws with a target that speaks first (VM-2356)', () => {
  /** Accepted by the node; what `t` receives now comes before the caller has its socket. */
  function open() {
    const t = setup();
    const opening = t.client.ws({ ...REQ, method: 'GET', path: '/' });
    t.client.handle({ type: 'tunnel.response', stream_id: t.id(), status: 101, headers: [] });
    const data = (text: string, binary = false) =>
      t.client.handle({ type: 'tunnel.data', stream_id: t.id(), data: Buffer.from(text).toString('base64'), binary });
    return { ...t, opening, data };
  }

  it('messages that come right behind the answer are handed over, in order and before later ones', async () => {
    const t = open();
    t.data('one');
    t.data('two', true);
    const socket = await t.opening;
    const got: [string, boolean][] = [];
    socket.onMessage = (d, binary) => got.push([d.toString(), binary]);
    t.data('three');
    expect(got).toEqual([
      ['one', false],
      ['two', true],
      ['three', false],
    ]);
  });

  it.each([
    ['closes', 4000, (c: TunnelClient, id: string) => c.handle({ type: 'tunnel.end', stream_id: id, code: 4000 })],
    ['is lost with the node', 1011, (c: TunnelClient) => c.closeAll()],
  ] as const)('a target that speaks and %s at once: the messages, then one close with %i', async (_n, code, end) => {
    for (const closeFirst of [false, true]) {
      const t = open();
      t.data('bye');
      end(t.client, t.id());
      const socket = await t.opening;
      const got: unknown[] = [];
      const listen = [
        () => (socket.onMessage = (d) => got.push(d.toString())),
        () => (socket.onClose = (c) => got.push(c)),
      ];
      for (const set of closeFirst ? listen.reverse() : listen) set();
      expect(got).toEqual(['bye', code]);
      expect(t.client.size).toBe(0);
    }
  });
});
