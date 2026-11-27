// The DevTools forwarder of browser sessions (task 361), run as a real child process with a fake `chromium` on PATH:
// it only relays connections whose first request carries the session token, and Chromium never sees the token.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { BROWSER_FORWARDER, BROWSER_TOKEN_HEADER } from './browsers.js';

const TOKEN = 'a'.repeat(64);
let dir: string;
let child: ChildProcess;
let port = 0;

// Answers every request with the headers it saw and whether VIBEM_BROWSER_TOKEN reached its environment.
const FAKE_CHROMIUM = `#!/usr/bin/env node
const http = require('node:http');
const port = Number(process.argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  // Like Chromium: URLs are built from the Host header, and only an IP or localhost Host is answered.
  if (!/^(\\d{1,3}(\\.\\d{1,3}){3}|localhost)(:\\d+)?$/.test(req.headers.host || '')) {
    res.statusCode = 500;
    return res.end('Host header is specified and is not an IP address or localhost.');
  }
  res.end(JSON.stringify({ url: req.url, token_env: 'VIBEM_BROWSER_TOKEN' in process.env, ports_env: 'VIBEM_BROWSER_PORTS' in process.env, ws: 'ws://' + req.headers.host + '/devtools/browser/x' }));
}).listen(port, '127.0.0.1', () => console.log('fake chromium ready'));
`;

function start(listen: number, inner: number, token = TOKEN): Promise<void> {
  child = spawn(process.execPath, [join(dir, 'fwd.mjs'), '--headless'], {
    env: { PATH: `${dir}:${process.env.PATH}`, VIBEM_BROWSER_TOKEN: token, VIBEM_BROWSER_PORTS: `${listen}:${inner}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (c: Buffer) => c.toString().includes('ready') && resolve());
    child.on('exit', (code) => reject(new Error(`forwarder exited ${code}`)));
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-fwd-'));
  writeFileSync(join(dir, 'fwd.mjs'), BROWSER_FORWARDER);
  writeFileSync(join(dir, 'chromium'), FAKE_CHROMIUM);
  chmodSync(join(dir, 'chromium'), 0o755);
  // freeTestPort only probes, so a start that loses a port race is retried on fresh ports.
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    port = await freeTestPort(3101 + ((attempt * 5) % 16));
    const inner = await freeTestPort(port + 1);
    try {
      await start(port, inner);
      await new Promise((r) => setTimeout(r, 100)); // the forwarder listens right after spawning Chromium
      return;
    } catch (err) {
      last = err;
      child.kill('SIGKILL');
    }
  }
  throw last;
});

afterAll(() => {
  child?.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
});

/** A raw HTTP exchange (the forwarder closes refused connections). */
function raw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    let out = '';
    s.on('data', (d) => {
      out += d.toString();
      if (out.includes('\r\n\r\n') && /content-length: (\d+)/i.test(out)) {
        const len = Number(/content-length: (\d+)/i.exec(out)![1]);
        if (out.length - out.indexOf('\r\n\r\n') - 4 >= len) s.end();
      }
    });
    s.on('end', () => resolve(out));
    s.on('close', () => resolve(out));
    s.on('error', reject);
    s.write(request);
  });
}

describe('browser CDP forwarder (task 361)', () => {
  it('refuses requests without or with a wrong token', async () => {
    expect(await raw('GET /json/version HTTP/1.1\r\nhost: x\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/);
    expect(
      await raw(`GET /json/version HTTP/1.1\r\nhost: x\r\n${BROWSER_TOKEN_HEADER}: ${'b'.repeat(64)}\r\n\r\n`),
    ).toMatch(/^HTTP\/1\.1 403/);
    expect(await raw(`GET / HTTP/1.1\r\n${BROWSER_TOKEN_HEADER}: short\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/);
    // A token in the request line or body is no header.
    expect(await raw(`GET /?${BROWSER_TOKEN_HEADER}: ${TOKEN} HTTP/1.1\r\nhost: x\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/);
  });

  it('relays requests carrying the token; Chromium sees neither the token nor the port override', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { headers: { [BROWSER_TOKEN_HEADER]: TOKEN } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: '/json/version',
      token_env: false,
      ports_env: false,
      ws: `ws://127.0.0.1:${port}/devtools/browser/x`,
    });
    // Header names are case-insensitive.
    expect(await raw(`GET /json/list HTTP/1.1\r\nHost: x\r\nX-Vibem-Browser-Token: ${TOKEN}\r\n\r\n`)).toMatch(
      /^HTTP\/1\.1 200[\s\S]*"url":"\/json\/list"/,
    );
  });

  it('a request by host name (a restricted run via the egress sidecar, task 358) gets URLs with that name', async () => {
    const out = await raw(
      `GET /json/version HTTP/1.1\r\nHost: vibem-egress-r1:9222\r\n${BROWSER_TOKEN_HEADER}: ${TOKEN}\r\n\r\n`,
    );
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    const body = out.slice(out.indexOf('\r\n\r\n') + 4);
    expect(JSON.parse(body)).toMatchObject({
      url: '/json/version',
      ws: 'ws://vibem-egress-r1:9222/devtools/browser/x',
    });
    expect(Number(/content-length: (\d+)/i.exec(out)![1])).toBe(Buffer.byteLength(body));
  });

  it('does not start without a token', async () => {
    const c = spawn(process.execPath, [join(dir, 'fwd.mjs')], { env: { PATH: `${dir}:${process.env.PATH}` } });
    const code = await new Promise((r) => c.on('exit', r));
    expect(code).toBe(2);
  });
});
