// Bug hunt 2026-12-13 (git): a fetch pack the proxy fetched again after an upstream cut (VM-1716) counts the cut
// try's bytes as sent to the client: the slot (limiter stats, the run's trace line 'ended: ok … N MiB down') reports
// more than the client got. Helpers copied from packages/master/src/git/read-proxy-upload-pack.test.ts.
import { createServer, request as httpRequest, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from '../../../../packages/master/node_modules/fastify/fastify.js';
import { afterEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../../../packages/master/test/ports.js';
import type { GitProxySlot } from '../../../../packages/master/src/git/proxy-limiter.js';
import { forwardUploadPack } from '../../../../packages/master/src/git/read-proxy.js';

const PACK = Buffer.alloc(3 << 20, 7);
let upstream: Server | undefined;
let proxy: FastifyInstance | undefined;

afterEach(async () => {
  await proxy?.close();
  upstream?.closeAllConnections();
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream = proxy = undefined;
});

/**
 * An upstream whose n-th answer (1-based) is cut after 1 MiB when `cut(n)` says so (`'stall'`: after 1 MiB it sends
 * nothing more and keeps the connection open, like the GitHub answers of VM-1716); full otherwise.
 */
async function startUpstream(
  cut: (n: number) => boolean | 'stall',
  pack = PACK,
): Promise<{ url: URL; hits: { body: string; auth?: string }[] }> {
  const hits: { body: string; auth?: string }[] = [];
  const port = await freeTestPort();
  upstream = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      hits.push({ body: Buffer.concat(parts).toString(), auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
      const how = cut(hits.length);
      if (!how) return void res.end(pack);
      res.write(pack.subarray(0, 1 << 20));
      if (how !== 'stall') setTimeout(() => res.socket?.destroy(), 50);
    });
  });
  await new Promise<void>((r) => upstream!.listen(port, '127.0.0.1', () => r()));
  return { url: new URL(`http://127.0.0.1:${port}/repo.git/git-upload-pack`), hits };
}

async function startProxy(
  target: URL,
  limits: { maxBytes: number; maxMs: number; idleMs?: number },
  log: string[],
  slot?: GitProxySlot,
): Promise<number> {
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
      slot,
      { idleMs: 60_000, ...limits, attempts: 3, retryDelayMs: 1 },
    ),
  );
  await proxy.listen({ port, host: '127.0.0.1' });
  return port;
}

/**
 * POSTs a fetch request; resolves with the bytes received and how the answer ended (never hangs: 5 s guard).
 * `pauseMs`: the client stops reading after the first chunk for that long (a slow client, not a stalled upstream).
 */
function fetchPack(
  port: number,
  pauseMs = 0,
): Promise<{ status?: number; bytes: number; ended: 'end' | 'error' | 'hang' }> {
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
        res.on('data', (c: Buffer) => {
          if (pauseMs > 0 && bytes === 0) {
            res.pause();
            setTimeout(() => res.resume(), pauseMs);
          }
          bytes += c.length;
        });
        res.on('end', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'end' })));
        res.on('error', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'error' })));
      },
    );
    req.on('error', () => (clearTimeout(guard), resolve({ status, bytes, ended: 'error' })));
    req.end('0032want 0123456789012345678901234567890123456789\n00000009done\n');
  });
}

describe('git read proxy: bytes down after a retried pack', () => {
  it('counts what went to the client once, not the cut try as well', async () => {
    const up = await startUpstream((n) => n === 1);
    const log: string[] = [];
    let down = 0;
    const slot: GitProxySlot = {
      opTimeoutMs: Infinity,
      bytes: (direction, n) => {
        if (direction === 'down') down += n;
      },
      release: () => undefined,
    };
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000 }, log, slot);
    const got = await fetchPack(port);
    expect(got).toEqual({ status: 200, bytes: PACK.length, ended: 'end' });
    expect(up.hits).toHaveLength(2);
    expect(down).toBe(PACK.length);
  });
});
