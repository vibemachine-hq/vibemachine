import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { nodeFetch } from './http.js';

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler);
  const port = await freeTestPort();
  await new Promise<void>((r) => server!.listen(port, '127.0.0.1', r));
  return `http://127.0.0.1:${port}`;
}

describe('nodeFetch (task 227)', () => {
  it('sends method, headers and body; returns status, text and headers', async () => {
    const url = await serve((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        res.setHeader('set-cookie', ['a=1; Path=/', 'b=2']);
        res.writeHead(201, 'Made', { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            auth: req.headers.authorization,
            body,
            len: req.headers['content-length'],
          }),
        );
      });
    });
    const res = await nodeFetch(`${url}/x?y=1`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: '{"ä":1}',
    });
    expect(res).toMatchObject({ status: 201, ok: true, statusText: 'Made' });
    expect(JSON.parse(await res.text())).toEqual({ method: 'POST', auth: 'Bearer t', body: '{"ä":1}', len: '8' });
    expect(res.headers.get('Set-Cookie')).toBe('a=1; Path=/, b=2');
    expect(res.headers.get('x-missing')).toBeNull();
  });

  it('reports non-2xx as not ok and rejects on connection errors', async () => {
    const url = await serve((_req, res) => res.writeHead(404).end('{"error":{"code":"not_found","message":"no"}}'));
    const res = await nodeFetch(url, { method: 'GET', headers: {} });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    await expect(nodeFetch(url, { method: 'GET', headers: {} })).rejects.toThrow(/ECONNREFUSED/);
    await expect(nodeFetch('ftp://x', { method: 'GET', headers: {} })).rejects.toThrow(/unsupported/);
  });
});
