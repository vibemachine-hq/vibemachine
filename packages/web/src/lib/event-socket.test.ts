// The event socket notices a connection that went silent without being closed (VM-2728).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openEventSocket, SILENT_MS, WATCH_MS, type LiveState } from './event-socket.js';
import type { LiveEvent } from './events.js';

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  /** As on a dead connection: closing, but no close event. */
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

describe('openEventSocket', () => {
  let states: LiveState[];
  let events: LiveEvent[];
  let reopened: number;
  let stop: () => void;
  let page: EventTarget;
  const sockets = FakeSocket.all;
  const last = () => sockets.at(-1)!;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    page = new EventTarget();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'vm.test' });
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    states = [];
    events = [];
    reopened = 0;
    stop = openEventSocket({
      onState: (s) => states.push(s),
      onEvent: (e) => events.push(e),
      onReopened: () => reopened++,
      onPoll: () => undefined,
      onLost: () => undefined,
    });
  });
  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('gives up a silent connection, says reconnecting and resumes on a new one', () => {
    last().open();
    last().say({ type: 'alive' });
    last().say({ type: 'task.created', seq: 7 });
    vi.advanceTimersByTime(SILENT_MS + WATCH_MS);
    expect(states).toEqual(['live', 'reconnecting']);
    expect(sockets[0]!.closed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    expect(last().url).toBe('ws://vm.test/api/v1/events?alive=1&since_seq=7');
    last().open();
    expect(states.at(-1)).toBe('live');
    expect(reopened).toBe(1);
  });

  it('keeps a quiet connection that says it is alive, and hands no alive message on', () => {
    last().open();
    for (let i = 0; i < 10; i++) {
      last().say({ type: 'alive' });
      vi.advanceTimersByTime(30_000);
    }
    expect(sockets).toHaveLength(1);
    expect(states).toEqual(['live']);
    expect(events).toEqual([]);
  });

  it('expects no sign of life from a master that never sent one', () => {
    last().open();
    last().say({ type: 'task.created', seq: 1 });
    vi.advanceTimersByTime(10 * SILENT_MS);
    expect(sockets).toHaveLength(1);
  });

  it('gives up a connection attempt that gets no answer', () => {
    vi.advanceTimersByTime(SILENT_MS + WATCH_MS + 1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.closed).toBe(true);
  });

  it('back online: replaces a socket that still reads open', () => {
    last().open();
    page.dispatchEvent(new Event('offline'));
    page.dispatchEvent(new Event('online'));
    expect(sockets).toHaveLength(2);
    expect(states).toEqual(['live', 'reconnecting']);
    last().open();
    expect(states.at(-1)).toBe('live');
    expect(reopened).toBe(1);
  });

  it('opens nothing after it was stopped', () => {
    last().open();
    last().say({ type: 'alive' });
    stop();
    vi.advanceTimersByTime(10 * SILENT_MS);
    page.dispatchEvent(new Event('online'));
    expect(sockets).toHaveLength(1);
  });
});
