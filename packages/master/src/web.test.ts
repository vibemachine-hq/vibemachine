// Web UI serving (task 60): files, SPA fallback, cache headers, no traversal, API paths untouched.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptsEncoding, findWebRoot, registerWebUi, webBuildReader } from './web.js';

let dir: string;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  writeFileSync(join(dir, 'assets', 'app-1a2b.js'), 'console.log(1)');
  writeFileSync(join(dir, 'favicon.svg'), '<svg/>');
  writeFileSync(join(tmpdir(), 'vibem-web-secret.txt'), 'nope');
  app = Fastify();
  app.get('/api/v1/health', async () => ({ ok: true }));
  registerWebUi(app, dir, '/api/v1');
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('web UI serving (task 60)', () => {
  it('serves files, hashed assets immutable, and index.html for client routes', async () => {
    const asset = await app.inject({ url: '/assets/app-1a2b.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toMatch(/^text\/javascript/);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ url: '/favicon.svg' })).headers['content-type']).toBe('image/svg+xml');
    for (const url of ['/', '/projects/shop/board?task=SM-1', '/inbox']) {
      const page = await app.inject({ url });
      expect(page.statusCode).toBe(200);
      expect(page.headers['content-type']).toMatch(/^text\/html/);
      expect(page.headers['cache-control']).toBe('no-cache');
      expect(page.body).toContain('id="root"');
    }
  });

  it('sends the copy of a bundle the client accepts, the file itself otherwise (VM-3084)', async () => {
    const js = 'console.log(1)';
    const file = join(dir, 'assets', 'app-1a2b.js');
    writeFileSync(`${file}.br`, brotliCompressSync(js));
    writeFileSync(`${file}.gz`, gzipSync(js));
    const get = (accept?: string) =>
      app.inject({ url: '/assets/app-1a2b.js', headers: accept === undefined ? {} : { 'accept-encoding': accept } });
    const br = await get('gzip, deflate, br, zstd');
    expect(br.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(js);
    const gz = await get('gzip, deflate');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz.rawPayload).toString()).toBe(js);
    const plain = await get();
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toBe(js);
    for (const res of [br, gz, plain]) {
      expect(res.headers.vary).toBe('accept-encoding');
      expect(res.headers['content-type']).toMatch(/^text\/javascript/);
      expect(res.headers['cache-control']).toContain('immutable');
      expect(res.headers['content-length']).toBe(String(res.rawPayload.length));
    }
    // A build without copies, and files outside assets/.
    rmSync(`${file}.br`);
    expect((await get('br, gzip')).headers['content-encoding']).toBe('gzip');
    rmSync(`${file}.gz`);
    expect((await get('br, gzip')).body).toBe(js);
    const page = await app.inject({ url: '/', headers: { 'accept-encoding': 'br, gzip' } });
    expect(page.headers['content-encoding']).toBeUndefined();
  });

  it('acceptsEncoding: own entry before the wildcard, q=0 refuses', () => {
    expect(acceptsEncoding('GZIP;q=0.5, br', 'gzip')).toBe(true);
    expect(acceptsEncoding('gzip; q=0, *', 'gzip')).toBe(false);
    expect(acceptsEncoding('*, gzip;q=0', 'gzip')).toBe(false);
    expect(acceptsEncoding('*', 'br')).toBe(true);
    expect(acceptsEncoding('*;q=0', 'br')).toBe(false);
    expect(acceptsEncoding('identity', 'br')).toBe(false);
    expect(acceptsEncoding(undefined, 'br')).toBe(false);
  });

  it('missing assets are 404, traversal never leaves the root, API paths are not the SPA', async () => {
    expect((await app.inject({ url: '/assets/old-0000.js' })).statusCode).toBe(404);
    const up = await app.inject({ url: '/..%2Fvibem-web-secret.txt' });
    expect(up.body).not.toContain('nope');
    expect((await app.inject({ url: '/api/v1/health' })).json()).toEqual({ ok: true });
    const unknown = await app.inject({ url: '/api/v1/nope' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers['content-type']).toMatch(/json/);
  });

  it('a share POST the service worker did not take is drained and redirected to the sheet (VM-1780)', async () => {
    const boundary = '----vm1780';
    const body =
      `--${boundary}\r\ncontent-disposition: form-data; name="text"\r\n\r\nhello\r\n` +
      `--${boundary}\r\ncontent-disposition: form-data; name="files"; filename="a.png"\r\ncontent-type: image/png\r\n\r\n` +
      `${'x'.repeat(4096)}\r\n--${boundary}--\r\n`;
    const res = await app.inject({
      method: 'POST',
      url: '/share',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/share?failed=no-worker');
    const plain = await app.inject({
      method: 'POST',
      url: '/share',
      payload: 'x=1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(plain.statusCode).toBe(303);
    // The API keeps its own parsers.
    expect((await app.inject({ url: '/share' })).headers['content-type']).toMatch(/^text\/html/);
  });

  it('webBuildReader: the build id of build-id.json, re-read when the file changes, null when absent or bad (VM-343)', () => {
    const read = webBuildReader(dir);
    expect(read()).toBeNull();
    const file = join(dir, 'build-id.json');
    writeFileSync(file, JSON.stringify({ id: 'abc123-mx1' }));
    utimesSync(file, 1000, 1000);
    expect(read()).toBe('abc123-mx1');
    writeFileSync(file, JSON.stringify({ id: 'def456-mx2' }));
    utimesSync(file, 2000, 2000);
    expect(read()).toBe('def456-mx2');
    writeFileSync(file, JSON.stringify({ id: '<script>' }));
    utimesSync(file, 3000, 3000);
    expect(read()).toBeNull();
    expect(webBuildReader(null)()).toBeNull();
  });

  it('findWebRoot: VIBEM_WEB_DIR first, null without an index.html', () => {
    expect(findWebRoot({ VIBEM_WEB_DIR: dir })).toBe(dir);
    const empty = mkdtempSync(join(tmpdir(), 'vibem-web-empty-'));
    const found = findWebRoot({ VIBEM_WEB_DIR: empty });
    expect(found === null || found.endsWith(join('web', 'dist')) || found === '/app/web').toBe(true);
    rmSync(empty, { recursive: true, force: true });
  });
});
