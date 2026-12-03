// Test ports (task VM-644): freeTestPort(from) wraps around to 3101 instead of throwing at the end of the range.
import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { freeTestPort } from './ports.js';

const held: Server[] = [];
const hold = (port: number) =>
  new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      held.push(srv);
      resolve(true);
    });
  });
afterEach(async () => {
  await Promise.all(held.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('freeTestPort (VM-644)', () => {
  it('wraps around from 3119 when 3119 is taken; an explicit range stays exact', async () => {
    // Held here, or already held by another worker: taken either way.
    await hold(3119);
    const port = await freeTestPort(3119);
    expect(port).toBeGreaterThanOrEqual(3101);
    expect(port).toBeLessThan(3119);
    await expect(freeTestPort(3119, 3119)).rejects.toThrow('no free test port in 3119..3119');
  });

  it('a start past the range (a retry after 3119) begins at 3101', async () => {
    const port = await freeTestPort(3120);
    expect(port).toBeGreaterThanOrEqual(3101);
    expect(port).toBeLessThanOrEqual(3119);
  });
});
