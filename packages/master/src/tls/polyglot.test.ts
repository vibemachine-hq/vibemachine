import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { polyglotServer, type PolyglotServer } from './polyglot.js';

let poly: PolyglotServer | undefined;
afterEach(async () => {
  if (poly?.server.listening) await new Promise((resolve) => poly?.server.close(resolve));
  poly = undefined;
});

async function listen(): Promise<number> {
  // No certificate: these tests never complete a TLS handshake.
  poly = polyglotServer((_req, res) => res.end('ok'), {});
  const server = poly.server;
  return listenOnTestPort(
    (port) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      }),
  );
}

async function open(port: number, allowHalfOpen = false): Promise<Socket> {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen });
  await new Promise((resolve) => socket.once('connect', resolve));
  // Let the server see the connection.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return socket;
}

const closed = (socket: Socket) => new Promise<void>((resolve) => socket.once('close', () => resolve()));

describe('polyglotServer (VM-331)', () => {
  it('closes at once while a connection has sent nothing yet', async () => {
    const socket = await open(await listen());
    const gone = closed(socket);
    const started = Date.now();
    await new Promise((resolve) => poly?.server.close(resolve));
    expect(Date.now() - started).toBeLessThan(2_000);
    await gone;
  });

  it('drops a connection whose client hangs up before its first byte', async () => {
    // Half-open like the server: only the server's destroy closes it.
    const socket = await open(await listen(), true);
    const gone = closed(socket);
    socket.end();
    await gone;
    const count = await new Promise<number>((resolve, reject) =>
      poly?.server.getConnections((err, n) => (err ? reject(err) : resolve(n))),
    );
    expect(count).toBe(0);
  });

  it('still serves plain HTTP', async () => {
    const port = await listen();
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } });
    expect(await res.text()).toBe('ok');
  });
});
