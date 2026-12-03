// The master's internal CA in run sessions (task VM-34): with `VIBEM_CA_FILE` the CLI trusts that CA for https, pinned
// — the address a session uses (the node's master URL, the egress sidecar) need not be in the certificate.
import { createServer, type Server } from 'node:https';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { createCa, issueCert } from '../../master/src/tls/x509.js';
import { nodeFetch, pinnedFetch, pinnedRawFetch, readPinnedCa } from './http.js';

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

const ca = createCa('VibeMachine test CA');
// A certificate for another name only: 127.0.0.1 is not in it.
const leaf = issueCert({ cn: 'master', dns: ['master.example'], days: 30, issuer: ca });

async function serve(): Promise<string> {
  server = createServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, body }));
    });
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server!.listen(port, '127.0.0.1', r));
  return `https://127.0.0.1:${port}`;
}

describe('pinned internal CA (VM-34)', () => {
  it('JSON requests trust the pinned CA whatever the host name; without it they fail', async () => {
    const url = await serve();
    const res = await pinnedFetch(ca.cert)(`${url}/api`, { method: 'POST', headers: {}, body: '{"a":1}' });
    expect(JSON.parse(await res.text())).toEqual({ method: 'POST', body: '{"a":1}' });
    await expect(nodeFetch(`${url}/api`, { method: 'GET', headers: {} })).rejects.toThrow();
    // Another CA is not trusted.
    const other = createCa('Someone else');
    await expect(pinnedFetch(other.cert)(`${url}/api`, { method: 'GET', headers: {} })).rejects.toThrow();
  });

  it('raw requests (binary bodies, streamed responses) too', async () => {
    const url = await serve();
    const res = await pinnedRawFetch(ca.cert)(`${url}/raw`, { method: 'PUT', body: new Uint8Array([104, 105]) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ method: 'PUT', body: 'hi' });
  });

  it('reads the CA from VIBEM_CA_FILE; a missing or non-PEM file is ignored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-ca-'));
    writeFileSync(join(dir, 'ca.pem'), ca.cert);
    writeFileSync(join(dir, 'junk'), 'hello');
    expect(await readPinnedCa({ VIBEM_CA_FILE: join(dir, 'ca.pem') })).toBe(ca.cert);
    expect(await readPinnedCa({ VIBEM_CA_FILE: join(dir, 'junk') })).toBeUndefined();
    expect(await readPinnedCa({ VIBEM_CA_FILE: join(dir, 'missing') })).toBeUndefined();
    expect(await readPinnedCa({})).toBeUndefined();
  });
});
