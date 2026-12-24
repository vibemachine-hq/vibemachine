// A probe connection that dies without a close (the master loses power, the network changes, a router drops the entry)
// is noticed by its silence and opened again (VM-2434); one whose pings are answered stays.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProbeClient, type ProbeWebSocket } from './client.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-nodb-'));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** A socket whose other end is gone: it stays open, takes what is sent and never answers. */
class SilentSocket implements ProbeWebSocket {
  readyState = 1;
  onopen: ProbeWebSocket['onopen'] = null;
  onmessage: ProbeWebSocket['onmessage'] = null;
  onclose: ProbeWebSocket['onclose'] = null;
  onerror: ProbeWebSocket['onerror'] = null;
  send(): void {}
  pings = 0;
  /** The master answers pings (a live connection). */
  answers = false;
  private readonly pong: (() => void)[] = [];
  ping(): void {
    this.pings += 1;
    if (this.answers) for (const l of this.pong) l();
  }
  on(event: 'ping' | 'pong', listener: () => void): void {
    if (event === 'pong') this.pong.push(listener);
  }
  close(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
  terminate(): void {
    this.close(1006);
  }
}

async function probe() {
  const sockets: SilentSocket[] = [];
  writeFileSync(join(dir, 'probe.state'), JSON.stringify({ probe_id: 'P1', secret: 'x' }));
  const client = new ProbeClient({
    master: 'https://master.example.com:3100',
    statePath: join(dir, 'probe.state'),
    hello: () => ({ proto: 1, version: '0.4.0', hostname: 'box', arch: 'amd64', os: 'Debian' }),
    host: {} as never,
    connect: () => {
      const s = new SilentSocket();
      sockets.push(s);
      return s;
    },
    register: () => Promise.reject(new Error('not used')),
    run: () => Promise.reject(new Error('not used')),
    initialBackoffMs: 1000,
  });
  await client.ensureRegistered();
  client.start();
  sockets[0]!.onopen?.({});
  return { client, sockets };
}

it('control: a closed connection is opened again', async () => {
  const { client, sockets } = await probe();
  sockets[0]!.close(1006);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sockets.length).toBe(2);
  client.stop();
});

it('a connection that has been silent for an hour is opened again', async () => {
  const { client, sockets } = await probe();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(sockets.length).toBeGreaterThan(1);
  client.stop();
});

it('a quiet connection whose pings are answered stays open; stop() ends the pings', async () => {
  const { client, sockets } = await probe();
  sockets[0]!.answers = true;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(sockets.length).toBe(1);
  expect(sockets[0]!.pings).toBeGreaterThan(100);
  client.stop();
  expect(vi.getTimerCount()).toBe(0);
});
