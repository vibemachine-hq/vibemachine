import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { LiveLogins, LOGIN_CHECK_MS } from './live-logins.js';
import type { Principal } from './routes.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly codes: number[] = [];
  close(code: number) {
    this.readyState = 2;
    this.codes.push(code);
    this.emit('close');
  }
}

const token = { via: 'token', token: { id: 't' } } as Principal;
const session = { via: 'session', session: { id: 's' } } as Principal;
const trusted = { via: 'trusted' } as Principal;
let live: boolean;
let signOut: () => void;
let logins: LiveLogins;
const unlisten = vi.fn();
const active = vi.fn(() => live);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  live = true;
  logins = new LiveLogins({
    auth: { sessionActive: active, onSessionsEnded: (fn) => ((signOut = fn), unlisten) },
    tokens: { active },
  });
});
afterEach(() => {
  logins.stop();
  vi.useRealTimers();
});
const watch = (login: Principal | null) => {
  const socket = new FakeSocket();
  return { socket, check: logins.watch(socket as unknown as WebSocket, login) };
};

it.each([token, session])('an idle socket closes within the check interval once its login ended ($via)', (login) => {
  const { socket, check } = watch(login);
  vi.advanceTimersByTime(LOGIN_CHECK_MS);
  expect([check(), socket.codes]).toEqual([true, []]);
  live = false;
  vi.advanceTimersByTime(LOGIN_CHECK_MS);
  expect([check(), socket.codes]).toEqual([false, [4401]]);
});

it('a sign-out closes the ended sockets at once and leaves the live ones', () => {
  const ended = watch(session);
  const other = watch(trusted);
  live = false;
  signOut();
  expect([ended.socket.codes, other.socket.codes]).toEqual([[4401], []]);
});

it('recheck closes an ended socket at once and reports it once, before the peer answers', () => {
  const socket = new FakeSocket();
  const ended = vi.fn(() => socket.codes.length);
  logins.watch(socket as unknown as WebSocket, token, ended);
  logins.recheck();
  expect(ended).not.toHaveBeenCalled();
  live = false;
  logins.recheck();
  logins.recheck();
  expect([socket.codes, ended.mock.results.map((r) => r.value)]).toEqual([[4401], [1]]);
});

it('no login never passes; a failing check closes with 1011', () => {
  const none = watch(null);
  expect([none.check(), none.socket.codes]).toEqual([false, [4401]]);
  const failing = watch(token);
  active.mockImplementationOnce(() => {
    throw new Error('database closed');
  });
  expect([failing.check(), failing.socket.codes]).toEqual([false, [1011]]);
});

it('a closed socket is no longer checked; stop ends the listening', () => {
  watch(token).socket.close(1000);
  signOut();
  vi.advanceTimersByTime(LOGIN_CHECK_MS);
  expect(active).not.toHaveBeenCalled();
  logins.stop();
  expect(unlisten).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
