import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeAgent, SESSION_PUBLIC_ENV, type WebSocketLike } from './agent.js';

/** A socket that never opens; the test drives its events. */
class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  closed = 0;
  send(): void {}
  close(): void {
    this.closed++;
    this.readyState = 3;
  }
}

function agentWith(sockets: FakeSocket[], connectTimeoutMs = 10_000) {
  const states: string[] = [];
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({}) as never,
    heartbeat: () => ({}) as never,
    connect: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    initialBackoffMs: 100,
    random: () => 0.5,
    connectTimeoutMs,
    onState: (s) => states.push(s),
  });
  return { agent, states };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('NodeAgent connect failures (task 30)', () => {
  it('an error before open (no close event, as in Node 22) schedules a reconnect', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent, states } = agentWith(sockets);
    agent.start();
    sockets[0]!.onerror?.({});
    expect(agent.state).toBe('waiting');
    expect(sockets[0]!.closed).toBe(1);
    // A late close of the abandoned socket changes nothing.
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onerror?.({});
    vi.advanceTimersByTime(199);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1); // backoff doubled
    expect(sockets).toHaveLength(3);
    expect(states).toEqual(['connecting', 'waiting', 'connecting', 'waiting', 'connecting']);
    agent.stop();
  });

  it('a handshake that never opens times out and retries', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent } = agentWith(sockets, 1000);
    agent.start();
    vi.advanceTimersByTime(999);
    expect(agent.state).toBe('connecting');
    vi.advanceTimersByTime(1);
    expect(agent.state).toBe('waiting');
    expect(sockets[0]!.closed).toBe(1);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    agent.stop();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
    expect(agent.state).toBe('stopped');
  });

  it('an error after open waits for close', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const { agent } = agentWith(sockets);
    agent.start();
    sockets[0]!.readyState = 1;
    sockets[0]!.onopen?.({});
    sockets[0]!.onerror?.({});
    expect(agent.state).toBe('connecting');
    expect(sockets[0]!.closed).toBe(0);
    vi.advanceTimersByTime(20_000); // no connect timeout for an opened socket
    expect(sockets).toHaveLength(1);
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    expect(agent.state).toBe('waiting');
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    agent.stop();
  });
});

describe('SESSION_PUBLIC_ENV (tasks 273, 314)', () => {
  it('keeps identities and git provider addresses readable, never credentials', () => {
    for (const k of ['VIBEM_RUN_ID', 'VIBEM_PROJECT', 'VIBEM_GIT_ORIGIN', 'VIBEM_GITEA_URL', 'GITEA_HOST']) {
      expect(SESSION_PUBLIC_ENV.has(k)).toBe(true);
    }
    for (const k of ['VIBEM_TOKEN', 'VIBEM_GIT_TOKEN', 'GITEA_ACCESS_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      expect(SESSION_PUBLIC_ENV.has(k)).toBe(false);
    }
  });
});
