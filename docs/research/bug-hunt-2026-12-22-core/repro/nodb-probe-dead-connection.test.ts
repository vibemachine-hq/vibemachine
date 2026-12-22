// VM-2222 (core bug hunt 2026-12-22): a provisioning probe whose connection dies without a close (the master loses
// power, the Wi-Fi or VPN changes, a router drops the entry) never notices and never connects again. It sends nothing
// by itself, asks for no answer and has no time limit for silence. Expected: "Reconnects with back-off"
// (probe/client.ts, SPEC section 17.36), as the node agent does (heartbeat.ack and livenessTimeoutMs in agent.ts).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebSocketLike } from '../../../../packages/node/src/agent.js';
import { ProbeClient } from '../../../../packages/node/src/probe/client.js';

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
class SilentSocket implements WebSocketLike {
  readyState = 1;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  send(): void {}
  ping(): void {}
  on(): void {}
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
