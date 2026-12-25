// The master's side of a probe connection that died without a close (VM-2434): it is pinged, and ended when silent.
import { EventEmitter } from 'node:events';
import { PROBE_PROTOCOL } from '@vibem/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { ProbeService, type ProbeSocket } from './probes.js';

class Socket extends EventEmitter implements ProbeSocket {
  answers = true;
  terminated = false;
  send(): void {}
  ping(): void {
    if (this.answers) this.emit('pong');
  }
  close(): void {
    this.emit('close');
  }
  terminate(): void {
    this.terminated = true;
    this.emit('close');
  }
}

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  mdb.close();
});

it('a probe that stops answering pings shows as disconnected and its running command ends', async () => {
  const probes = new ProbeService({
    repos: mdb.repos,
    provision: { consume: () => ({ id: 'T1', name: 'box', test_run_id: null, test_machine_id: null }) as never },
  });
  const hello = { proto: PROBE_PROTOCOL, version: '0.4.0', hostname: 'box', arch: 'amd64' as const, os: 'Debian' };
  const { probe } = probes.register({ token: 'x', hello });
  const socket = new Socket();
  probes.attach(probe.id, socket);
  socket.emit('message', JSON.stringify({ type: 'hello', hello }));
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(probes.connected(probe.id)).toBe(true);

  probes.openSession(probe.id, 'S1', 'owner');
  const result = probes.exec(probe.id, 'S1', { argv: ['apt', 'update'] }, { timeout_s: 3600, actor: 'owner' });
  socket.answers = false;
  await vi.advanceTimersByTimeAsync(150_000);
  expect(socket.terminated).toBe(true);
  expect(probes.get(probe.id).status).toBe('disconnected');
  expect((await result).error).toContain('disconnected');
  expect(vi.getTimerCount()).toBe(0);
});
