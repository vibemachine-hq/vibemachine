// The egress proxy script (task 178), run as a real child process against a local upstream server.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../../master/test/ports.js';
import { EGRESS_PROXY_SCRIPT } from './script.js';

let upstream: Server;
let upstreamPort = 0;
let proxyPort = 0;
let forwardPort = 0;
let child: ChildProcess;
let dir: string;
const logs: string[] = [];

beforeAll(async () => {
  upstreamPort = await freeTestPort();
  upstream = createServer((req, res) => res.end(`upstream ${req.method} ${req.url}`));
  await new Promise<void>((r) => upstream.listen(upstreamPort, '127.0.0.1', r));
  dir = mkdtempSync(join(tmpdir(), 'vibem-egress-'));
  writeFileSync(join(dir, 'proxy.mjs'), EGRESS_PROXY_SCRIPT);
  // freeTestPort only probes: a parallel test file can take the port before the child binds it (EADDRINUSE → exit
  // 1), so a start that fails before "ready" is retried on fresh ports.
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    // Start points inside 3101–3117 (an explicit start does not wrap around), shifted per attempt.
    proxyPort = await freeTestPort(3101 + ((upstreamPort - 3101 + 1 + attempt * 5) % 16));
    forwardPort = await freeTestPort(proxyPort + 1);
    try {
      await startProxy();
      return;
    } catch (err) {
      lastError = err;
      logs.length = 0;
    }
  }
  throw lastError;
});

function startProxy(): Promise<void> {
  child = spawn(process.execPath, [join(dir, 'proxy.mjs')], {
    env: {
      PATH: process.env.PATH,
      VIBEM_EGRESS_PORT: String(proxyPort),
      VIBEM_EGRESS_ALLOW: JSON.stringify(['127.0.0.0/8', '*.example.com']),
      VIBEM_EGRESS_FORWARDS: JSON.stringify([{ port: forwardPort, target: `127.0.0.1:${upstreamPort}` }]),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (c: Buffer) => {
      logs.push(...c.toString().split('\n').filter(Boolean));
      if (logs.some((l) => l.includes('"kind":"ready"'))) resolve();
    });
    child.on('exit', (code) => reject(new Error(`proxy exited ${code}`)));
  });
}

afterAll(async () => {
  child?.kill('SIGTERM');
  await new Promise<void>((r) => upstream.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

/** An absolute-URI request through the proxy. */
function viaProxy(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** CONNECT through the proxy; returns the status line and, when tunnelled, a plain HTTP response over the tunnel. */
function tunnel(target: string): Promise<{ status: string; body?: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
    let buf = '';
    let tunnelled = false;
    s.on('data', (c: Buffer) => {
      buf += c.toString();
      if (!tunnelled && buf.includes('\r\n\r\n')) {
        const status = buf.split('\r\n')[0]!;
        if (!status.includes(' 200 ')) {
          s.destroy();
          resolve({ status });
          return;
        }
        tunnelled = true;
        buf = '';
        s.write('GET /tunnelled HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
      }
    });
    s.on('end', () => (tunnelled ? resolve({ status: '200', body: buf }) : resolve({ status: buf.split('\r\n')[0]! })));
    s.on('error', reject);
  });
}

describe('egress proxy script (task 178)', () => {
  it('proxies allowed HTTP and CONNECT, blocks the rest with 403 and logs every decision', async () => {
    expect(await viaProxy(`http://127.0.0.1:${upstreamPort}/a?b=1`)).toEqual({
      status: 200,
      body: 'upstream GET /a?b=1',
    });
    const blocked = await viaProxy(`http://localhost:${upstreamPort}/`);
    expect(blocked.status).toBe(403);
    expect(blocked.body).toContain('blocked by the run network policy: localhost');

    const ok = await tunnel(`127.0.0.1:${upstreamPort}`);
    expect(ok.status).toBe('200');
    expect(ok.body).toContain('upstream GET /tunnelled');
    expect((await tunnel('evil.test:443')).status).toContain('403');
    // `*.example.com` allows sub-domains only (the CONNECT is allowed, the upstream then fails: 502).
    expect((await tunnel('example.com:443')).status).toContain('403');
    expect((await tunnel('a.example.com.invalid:443')).status).toContain('403');
    expect(await viaProxy('/relative')).toMatchObject({ status: 400 });

    const decisions = logs.map((l) => JSON.parse(l) as { kind: string; host?: string; allowed?: boolean });
    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'connect', host: 'evil.test', allowed: false }));
    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'http', host: '127.0.0.1', allowed: true }));
  });

  it('allows a wildcard sub-domain (upstream failure is a 502, not a 403)', async () => {
    expect((await tunnel('nonexistent.example.com:1')).status).toContain('502');
  });

  it('forwards TCP ports to their target', async () => {
    const res = await fetch(`http://127.0.0.1:${forwardPort}/fwd`);
    expect(await res.text()).toBe('upstream GET /fwd');
  });

  it('survives clients that reset the connection after a refusal; allowed hosts and forwards keep working (task 311)', async () => {
    // curl's behaviour on a denied HTTPS URL: CONNECT, the TLS hello right behind it, then a reset.
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const s = connect(proxyPort, '127.0.0.1', () => {
          s.write('CONNECT denied.test:443 HTTP/1.1\r\nhost: denied.test:443\r\n\r\n');
          s.write(Buffer.alloc(512, 0x16));
          setTimeout(() => {
            s.resetAndDestroy();
            resolve();
          }, 5);
        });
        s.on('error', () => resolve());
      });
    }
    // A malformed request reset mid-way and a forward client that resets.
    await new Promise<void>((resolve) => {
      const s = connect(proxyPort, '127.0.0.1', () => {
        s.write('\x00\x01garbage\r\n\r\n');
        setTimeout(() => (s.resetAndDestroy(), resolve()), 5);
      });
      s.on('error', () => resolve());
    });
    await new Promise<void>((resolve) => {
      const s = connect(forwardPort, '127.0.0.1', () => {
        s.write('GET /');
        s.resetAndDestroy();
        resolve();
      });
      s.on('error', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(child.exitCode).toBeNull();
    expect((await tunnel(`127.0.0.1:${upstreamPort}`)).body).toContain('upstream GET /tunnelled');
    expect(await viaProxy(`http://127.0.0.1:${upstreamPort}/after`)).toMatchObject({ status: 200 });
    expect(await (await fetch(`http://127.0.0.1:${forwardPort}/after`)).text()).toBe('upstream GET /after');
  });
});
