// A fetch's pack through the git read proxy when the upstream cuts its answer short (VM-1716): the proxy retries while
// nothing went to the client, and a cut after the answer started streaming ends the client's answer instead of leaving
// it waiting for bytes that never come.
import { createServer, request as httpRequest, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../test/ports.js';
import { forwardUploadPack } from './read-proxy.js';

const PACK = Buffer.alloc(3 << 20, 7);
let upstream: Server | undefined;
let proxy: FastifyInstance | undefined;

afterEach(async () => {
  await proxy?.close();
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream = proxy = undefined;
});

/** An upstream whose n-th answer (1-based) is cut after 1 MiB when `cut(n)` says so; full otherwise. */
async function startUpstream(
  cut: (n: number) => boolean,
): Promise<{ url: URL; hits: { body: string; auth?: string }[] }> {
  const hits: { body: string; auth?: string }[] = [];
  const port = await freeTestPort();
  upstream = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      hits.push({ body: Buffer.concat(parts).toString(), auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
      if (!cut(hits.length)) return void res.end(PACK);
      res.write(PACK.subarray(0, 1 << 20));
      setTimeout(() => res.socket?.destroy(), 50);
    });
  });
  await new Promise<void>((r) => upstream!.listen(port, '127.0.0.1', () => r()));
  return { url: new URL(`http://127.0.0.1:${port}/repo.git/git-upload-pack`), hits };
}

async function startProxy(target: URL, limits: { maxBytes: number; maxMs: number }, log: string[]): Promise<number> {
  const port = await freeTestPort();
  proxy = Fastify();
  proxy.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  proxy.post('/repo.git/git-upload-pack', (request, reply) =>
    forwardUploadPack(
      request,
      reply,
      target,
      'Basic dXBzdHJlYW0=',
      (status, error) => log.push(error ? `error: ${error}` : `status ${status}`),
      undefined,
      { ...limits, attempts: 3, retryDelayMs: 1 },
    ),
  );
  await proxy.listen({ port, host: '127.0.0.1' });
  return port;
}

/** POSTs a fetch request; resolves with the bytes received and how the answer ended (never hangs: 5 s guard). */
function fetchPack(port: number): Promise<{ status?: number; bytes: number; ended: 'end' | 'error' | 'hang' }> {
  return new Promise((resolve) => {
    let bytes = 0;
    let status: number | undefined;
    const guard = setTimeout(() => resolve({ status, bytes, ended: 'hang' }), 5000);
    const req = httpRequest(
      // No pooled keep-alive socket: the next test's proxy may listen on the same port.
      {
        agent: false,
        host: '127.0.0.1',
        port,
        path: '/repo.git/git-upload-pack',
        method: 'POST',
        headers: { 'content-type': 'application/x-git-upload-pack-request' },
      },
      (res) => {
        status = res.statusCode;
        res.on('data', (c: Buffer) => (bytes += c.length));
        res.on('end', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'end' })));
        res.on('error', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'error' })));
      },
    );
    req.on('error', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'error' })));
    req.end('0032want 0123456789012345678901234567890123456789\n00000009done\n');
  });
}

describe('git read proxy: a fetch pack cut short by the upstream (VM-1716)', () => {
  it('is fetched again and the client gets the whole pack once', async () => {
    const up = await startUpstream((n) => n === 1);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000 }, log);
    const got = await fetchPack(port);
    expect(got).toEqual({ status: 200, bytes: PACK.length, ended: 'end' });
    expect(up.hits).toHaveLength(2);
    expect(up.hits[1]!.body).toBe(up.hits[0]!.body);
    expect(up.hits[0]!.body).toContain('want 0123456789');
    expect(up.hits[0]!.auth).toBe('Basic dXBzdHJlYW0=');
    expect(log[0]).toMatch(/trying again \(attempt 2 of 3\)/);
    expect(log.at(-1)).toBe('status 200');
  });

  it('answers 502 after the last attempt instead of hanging', async () => {
    const up = await startUpstream(() => true);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000 }, log);
    const got = await fetchPack(port);
    expect(got.ended).toBe('end');
    expect(got.status).toBe(502);
    expect(got.bytes).toBe(0);
    expect(up.hits).toHaveLength(3);
    expect(log.at(-1)).toMatch(/\(3 attempts\)$/);
  });

  it('a pack over the spool limit streams, and a cut then ends the client answer at once', async () => {
    const up = await startUpstream(() => true);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 10, maxMs: 60_000 }, log);
    const got = await fetchPack(port);
    expect(got.ended).toBe('error');
    expect(got.bytes).toBeGreaterThan(0);
    expect(got.bytes).toBeLessThan(PACK.length);
    expect(up.hits).toHaveLength(1);
    expect(log.at(-1)).toMatch(/upstream connection cut mid-answer/);
  });

  it('a whole pack within the limits arrives unchanged in one try', async () => {
    const up = await startUpstream(() => false);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000 }, log);
    expect(await fetchPack(port)).toEqual({ status: 200, bytes: PACK.length, ended: 'end' });
    expect(up.hits).toHaveLength(1);
    expect(log).toEqual(['status 200']);
  });
});

describe('VIBEM_GIT_PROXY_SPOOL_MB (VM-1716)', () => {
  it('defaults to 96 MiB, 0 or junk turns spooling off, values are capped at 1 GiB', async () => {
    const { uploadPackSpoolMb } = await import('./read-proxy.js');
    expect(uploadPackSpoolMb({})).toBe(96);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '0' })).toBe(0);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: 'x' })).toBe(0);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '200' })).toBe(200);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '5000' })).toBe(1024);
  });
});
