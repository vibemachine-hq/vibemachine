// VM-2850: attach and exec start through the run socket: streams both ways once the daemon took the connection over,
// one answer and a closed connection otherwise.
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownedLabelFilter } from './proxy-policy.js';
import { RunDockerProxy } from './socket-proxy.js';

const RUN_ID = '01M8PROXYTEST0000000000000';
const OWNED = Object.fromEntries(ownedLabelFilter(RUN_ID).map((l) => l.split('=') as [string, string]));

describe('RunDockerProxy upgrades (VM-2850)', () => {
  let dir: string;
  let daemon: Server;
  let proxy: RunDockerProxy;
  let calls: string[];
  /** Whether the daemon takes the connection over (else it answers 409 and keeps it alive). */
  let accept: boolean;
  /** Body the daemon got with an accepted upgrade, and the stream data after it. */
  let got: string;
  const open = new Set<Duplex>();

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-upgrade-'));
    calls = [];
    accept = true;
    got = '';
    daemon = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const inspect = req.method === 'GET';
      req.resume();
      req.on('end', () => {
        res.writeHead(inspect ? 200 : 409, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            inspect ? { Id: 'c1', ContainerID: 'c1', Config: { Labels: OWNED } } : { message: 'conflict' },
          ),
        );
      });
    });
    // Without `accept` the upgrade is an ordinary request on a connection that stays open, as in dockerd.
    Object.assign(daemon, { shouldUpgradeCallback: () => accept });
    daemon.on('upgrade', (req, socket, head) => {
      calls.push(`${req.method} ${req.url} upgraded`);
      open.add(socket);
      socket.on('error', () => undefined);
      socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nhello ');
      const echo = (d: Buffer) => {
        got += d.toString('utf8');
        if (got.endsWith('ping')) socket.write('pong');
      };
      if (head.length) echo(head);
      socket.on('data', echo);
      socket.on('end', () => socket.end('bye'));
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'daemon.sock'), resolve));
    proxy = new RunDockerProxy({
      daemonSocket: join(dir, 'daemon.sock'),
      socketPath: join(dir, 'r', 'run.sock'),
      runContainer: 'vibem-run-proxytest',
      run: { runId: RUN_ID, projectId: 'p', network: 'n', restricted: false, memLimitMb: 512 },
    });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.close();
    for (const s of open) s.destroy();
    open.clear();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  function client(): { socket: Socket; until: (text: string) => Promise<string>; ended: Promise<string> } {
    const socket = connect({ path: proxy.socketPath, allowHalfOpen: true });
    let text = '';
    const ended = new Promise<string>((resolve) => socket.on('end', () => resolve(text)));
    socket.on('data', (d: Buffer) => (text += d.toString('utf8')));
    const until = (want: string) =>
      new Promise<string>((resolve) => {
        const look = () => {
          if (!text.includes(want)) return;
          socket.off('data', look);
          resolve(text);
        };
        socket.on('data', look);
        look();
      });
    return { socket, until, ended };
  }
  const upgrade = (path: string, body = '') =>
    `POST /v1.47${path} HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  const next = 'POST /v1.47/containers/create HTTP/1.1\r\nHost: d\r\nContent-Length: 2\r\n\r\n{}';

  it('exec start: body, then both directions, then the end of stdin', async () => {
    const c = client();
    const request = upgrade('/exec/e1/start', '{"Tty":false}');
    // The body arrives in two pieces, the second one together with the first stream data.
    c.socket.write(request.slice(0, -5));
    await new Promise((resolve) => setImmediate(resolve));
    c.socket.write(`${request.slice(-5)}ping`);
    const text = await c.until('pong');
    expect(text).toMatch(/^HTTP\/1\.1 101 UPGRADED\r\n/);
    expect(text).toContain('hello ');
    c.socket.end();
    expect(await c.ended).toMatch(/bye$/);
    expect(got).toBe('{"Tty":false}ping');
  });

  it('attach without a body', async () => {
    const c = client();
    c.socket.write(upgrade('/containers/c1/attach?stream=1&stdin=1'));
    await c.until('hello ');
    c.socket.write('ping');
    await c.until('pong');
    expect(calls).toContain('POST /v1.47/containers/c1/attach?stream=1&stdin=1 upgraded');
    c.socket.destroy();
  });

  it.each(['with the request', 'after the answer'])(
    'a refused upgrade ends the connection (more sent %s)',
    async (when) => {
      accept = false;
      const c = client();
      const first = upgrade('/containers/c1/attach');
      c.socket.write(when === 'with the request' ? first + next : first);
      await c.until('conflict');
      if (when === 'after the answer') c.socket.write(next);
      const text = await c.ended;
      expect(text).toMatch(/^HTTP\/1\.1 409 /);
      expect(text).toMatch(/\r\nConnection: close\r\n/);
      expect(text.match(/HTTP\/1\.1/g)).toHaveLength(1);
      // A later request of its own on a new connection has gone through by now, nothing of the old one has.
      const probe = client();
      probe.socket.write('GET /v1.47/_ping HTTP/1.1\r\nHost: d\r\nConnection: close\r\n\r\n');
      await probe.ended;
      expect(calls.filter((call) => call.includes('/create'))).toEqual([]);
      c.socket.destroy();
      probe.socket.destroy();
    },
  );

  it('a chunked upgrade request is refused', async () => {
    const c = client();
    c.socket.write(
      'POST /v1.47/exec/e1/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n',
    );
    expect(await c.ended).toMatch(/^HTTP\/1\.1 411 /);
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
    c.socket.destroy();
  });
});
