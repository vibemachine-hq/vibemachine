// A fetch's pack through the git read proxy when the upstream cuts its answer short (VM-1716): the proxy retries while
// nothing went to the client, and a cut after the answer started streaming ends the client's answer instead of leaving
// it waiting for bytes that never come.
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync, WriteStream } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listenOnTestPort, listenServerOnTestPort } from '../../test/ports.js';
import type { GitProxySlot } from './proxy-limiter.js';
import { forwardUploadPack } from './read-proxy.js';

const PACK = Buffer.alloc(3 << 20, 7);
let upstream: Server | undefined;
let proxy: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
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
  // Bound with a retry: another vitest worker may take the free port between the check and the bind (VM-2212).
  const port = await listenServerOnTestPort(upstream);
  return { url: new URL(`http://127.0.0.1:${port}/repo.git/git-upload-pack`), hits };
}

async function startProxy(
  target: URL,
  limits: { maxBytes: number; maxMs: number; idleMs?: number; spoolDir?: string; memoryBytes?: number },
  log: string[],
  slot?: GitProxySlot,
): Promise<number> {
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
  const app = proxy;
  return listenOnTestPort((port) => app.listen({ port, host: '127.0.0.1' }));
}

/**
 * POSTs a fetch request; resolves with the bytes received and how the answer ended (never hangs: `hang` after 5 s
 * without a byte). The guard counts from the last byte, not from the request (VM-1976): a 48 MiB answer in a worker
 * starved by other test files took 15 s while bytes kept coming; an answer that stops is still a hang.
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
          guard.refresh();
          if (pauseMs > 0 && bytes === 0) {
            res.pause();
            setTimeout(() => (guard.refresh(), res.resume()), pauseMs);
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

  it('counts the bytes down the client got once, not the cut try as well (VM-1797)', async () => {
    const up = await startUpstream((n) => n === 1);
    let down = 0;
    const slot: GitProxySlot = {
      opTimeoutMs: Infinity,
      bytes: (direction, n) => {
        if (direction === 'down') down += n;
      },
      release: () => undefined,
    };
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000 }, [], slot);
    expect(await fetchPack(port)).toEqual({ status: 200, bytes: PACK.length, ended: 'end' });
    expect(up.hits).toHaveLength(2);
    expect(down).toBe(PACK.length);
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

/** A slot that keeps the proxy's views (the run trace's `proxy view` lines). */
function viewSlot(views: string[]): GitProxySlot {
  return { opTimeoutMs: Infinity, bytes: () => undefined, release: () => undefined, view: (d) => views.push(d) };
}

describe('git read proxy: an upstream that stalls mid-pack (VM-1716)', () => {
  it('while spooling: ends the try with "upstream stalled" and fetches again; the client gets the whole pack', async () => {
    const up = await startUpstream((n) => (n === 1 ? 'stall' : false));
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 4000, idleMs: 200 }, log);
    const t0 = Date.now();
    expect(await fetchPack(port)).toEqual({ status: 200, bytes: PACK.length, ended: 'end' });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(up.hits).toHaveLength(2);
    expect(log[0]).toMatch(
      /^error: upstream stalled: no bytes for 0\.\d s after 1\.0 MiB; trying again \(attempt 2 of 3\)$/,
    );
    expect(log.at(-1)).toBe('status 200');
  });

  it('while streaming: ends the client answer with a named reason and records the proxy view', async () => {
    const up = await startUpstream(() => 'stall');
    const log: string[] = [];
    const views: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 10, maxMs: 4000, idleMs: 200 }, log, viewSlot(views));
    const t0 = Date.now();
    const got = await fetchPack(port);
    expect(got.ended).toBe('error');
    expect(got.bytes).toBe(1 << 20);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(up.hits).toHaveLength(1);
    expect(log.at(-1)).toMatch(/^error: upstream stalled: no bytes for 0\.\d s after 1\.0 MiB$/);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatch(
      /^proxy view \(upstream stalled: no bytes for 0\.\d s after 1\.0 MiB\): upstream 1\.0 MiB read, last read 0\.\d s ago, answer open, recv-q .+; client 1\.0 MiB written, last write 0\.\d s ago, 0 B in the proxy's buffer, send-q .+ — nothing is queued towards the client: the upstream stopped sending$/,
    );
  });

  it('a client that stops reading is not an upstream stall: the pack arrives whole, the view names the client', async () => {
    // Bigger than the loopback socket buffers, so the proxy's answer really waits for the client.
    const big = Buffer.alloc(48 << 20, 5);
    const up = await startUpstream(() => false, big);
    const log: string[] = [];
    const views: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 10, maxMs: 4000, idleMs: 150 }, log, viewSlot(views));
    expect(await fetchPack(port, 1500)).toEqual({ status: 200, bytes: big.length, ended: 'end' });
    expect(log).toEqual(['status 200']);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatch(/^proxy view \(the client has taken no bytes for [\d.]+ s\): .* — the client side is not/);
    // 48 MiB through three servers in one worker: slow when other test files load the machine (VM-1976).
  }, 60_000);

  it('records the proxy view when the client gives up on a stalled answer', async () => {
    const up = await startUpstream(() => 'stall');
    const log: string[] = [];
    const views: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 10, maxMs: 4000, idleMs: 60_000 }, log, viewSlot(views));
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port,
      path: '/repo.git/git-upload-pack',
      method: 'POST',
    });
    req.on('error', () => undefined);
    let bytes = 0;
    req.on('response', (res) =>
      res.on('data', (c: Buffer) => {
        bytes += c.length;
        if (bytes === 1 << 20) req.destroy();
      }),
    );
    req.end('0000');
    const end = Date.now() + 5000;
    while (views.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(views[0]).toMatch(/^proxy view \(client gone\): upstream 1\.0 MiB read, .* client 1\.0 MiB written, /);
  });
});

/** Waits (up to 2 s) until `dir` is empty: a spool file goes once its stream closed. */
async function gone(dir: string): Promise<void> {
  const end = Date.now() + 2000;
  while (readdirSync(dir).length > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(readdirSync(dir)).toEqual([]);
}

/** POSTs a fetch request and resolves with the whole answer body. */
function fetchBody(port: number): Promise<{ status?: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { agent: false, host: '127.0.0.1', port, path: '/repo.git/git-upload-pack', method: 'POST' },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end('0000');
  });
}

describe('git read proxy: fetch packs are not held whole in memory (VM-1917)', () => {
  // Patterned, so a byte out of order would show.
  const BIG = Buffer.from(Array.from({ length: 12 << 20 }, (_, i) => (i * 13 + (i >> 12)) & 255));

  it('a pack over the memory budget waits in a spool file, arrives byte for byte and the file goes', async () => {
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    const up = await startUpstream(() => false, BIG);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000, spoolDir, memoryBytes: 1 << 20 }, log);
    const got = await fetchBody(port);
    expect(got.status).toBe(200);
    expect(got.body.equals(BIG)).toBe(true);
    expect(log).toEqual(['status 200']);
    expect(existsSync(spoolDir)).toBe(true); // it was used
    await gone(spoolDir);
  });

  it('a cut try drops its spool file; the retry sends the whole pack once', async () => {
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    const up = await startUpstream((n) => n === 1, BIG);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000, spoolDir, memoryBytes: 256 << 10 }, log);
    const got = await fetchBody(port);
    expect(got.body.equals(BIG)).toBe(true);
    expect(up.hits).toHaveLength(2);
    await gone(spoolDir);
  });

  it('a 114 MiB pack cut after 96 MiB is fetched again within the default limit, in 4 MiB of memory (VM-2236)', async () => {
    const { UPLOAD_PACK_SPOOL_MAX_BYTES, UPLOAD_PACK_SPOOL_MAX_MS } = await import('./read-proxy.js');
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    const MIB = Buffer.alloc(1 << 20, 7);
    let hits = 0;
    let onDisk = 0;
    upstream = createServer((req, res) => {
      req.resume();
      const first = ++hits === 1;
      void (async () => {
        res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
        for (let i = 0; i < (first ? 100 : 114); i++) {
          if (!res.write(MIB)) await new Promise((r) => res.once('drain', r));
        }
        if (!first) return void res.end();
        // Cut once the proxy has spooled what was sent.
        const held = () => readdirSync(spoolDir).reduce((n, f) => n + statSync(join(spoolDir, f)).size, 0);
        await vi.waitFor(() => expect((onDisk = held())).toBeGreaterThanOrEqual(96 << 20), { timeout: 10_000 });
        res.socket?.destroy();
      })();
    });
    const upPort = await listenServerOnTestPort(upstream);
    const log: string[] = [];
    const port = await startProxy(
      new URL(`http://127.0.0.1:${upPort}/repo.git/git-upload-pack`),
      { maxBytes: UPLOAD_PACK_SPOOL_MAX_BYTES, maxMs: UPLOAD_PACK_SPOOL_MAX_MS, spoolDir },
      log,
    );
    // No byte reaches the client before the retry is complete: a guard of its own (the vitest timeout).
    const got = await fetchBody(port);
    expect(got.status).toBe(200);
    expect(got.body.length).toBe(114 << 20);
    expect(hits).toBe(2);
    expect(onDisk).toBeGreaterThanOrEqual(96 << 20);
    expect(log.at(-1)).toBe('status 200');
    await gone(spoolDir);
  });

  it('over the spool limit: the spooled part (memory and file) goes first, then the rest streams in order', async () => {
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    const up = await startUpstream(() => false, BIG);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 3 << 20, maxMs: 60_000, spoolDir, memoryBytes: 1 << 20 }, log);
    const got = await fetchBody(port);
    expect(got.body.equals(BIG)).toBe(true);
    expect(log).toEqual(['status 200']);
    await gone(spoolDir);
  });
});

describe('git read proxy: a spool file that cannot be written (VM-1971)', () => {
  const BIG = Buffer.from(Array.from({ length: 4 << 20 }, (_, i) => (i * 13 + (i >> 12)) & 255));
  const enospc = (_chunk: unknown, _encoding: unknown, cb: (err?: Error | null) => void) =>
    cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
  // Chunks buffered while the file opens or writes go out in one `_writev` (VM-2234: up to 2 MiB wait).
  const enospcv = (_chunks: unknown, cb: (err?: Error | null) => void) => enospc(undefined, undefined, cb);

  it('a full disk while spooling is a cut try: fetched again, the client gets the whole pack once', async () => {
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    // The first write of the first try fails, however its chunks are batched.
    let failed = false;
    const { _write, _writev } = WriteStream.prototype;
    vi.spyOn(WriteStream.prototype, '_write').mockImplementation(function (this: WriteStream, chunk, enc, cb) {
      if (failed) return _write.call(this, chunk, enc, cb);
      failed = true;
      enospc(chunk, enc, cb);
    });
    vi.spyOn(WriteStream.prototype, '_writev').mockImplementation(function (this: WriteStream, chunks, cb) {
      if (failed) return _writev!.call(this, chunks, cb);
      failed = true;
      enospcv(chunks, cb);
    });
    const up = await startUpstream(() => false, BIG);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000, spoolDir, memoryBytes: 1 << 20 }, log);
    const got = await fetchBody(port);
    expect(got.status).toBe(200);
    expect(got.body.equals(BIG)).toBe(true);
    expect(up.hits).toHaveLength(2);
    expect(log).toEqual([
      'error: the pack spool failed: ENOSPC: no space left on device, write; trying again (attempt 2 of 3)',
      'status 200',
    ]);
    await gone(spoolDir);
  });

  it('a spool directory that cannot be created ends in an error answer too (VM-2281)', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'file');
    writeFileSync(file, '');
    const up = await startUpstream(() => false);
    const log: string[] = [];
    const limits = { maxBytes: 64 << 20, maxMs: 60_000, spoolDir: join(file, 'git-proxy'), memoryBytes: 1 << 20 };
    const port = await startProxy(up.url, limits, log);
    expect(await fetchPack(port)).toEqual({ status: 502, bytes: 0, ended: 'end' });
    expect(up.hits).toHaveLength(3);
    expect(log.at(-1)).toMatch(/the pack spool failed: ENOTDIR.*\(3 attempts\)/);
  });

  it('a disk that stays full ends in an error answer, never a short 200, and leaves no file', async () => {
    const spoolDir = join(mkdtempSync(join(tmpdir(), 'vibem-proxy-spool-')), 'git-proxy');
    vi.spyOn(WriteStream.prototype, '_write').mockImplementation(enospc);
    vi.spyOn(WriteStream.prototype, '_writev').mockImplementation(enospcv);
    const up = await startUpstream(() => false, BIG);
    const log: string[] = [];
    const port = await startProxy(up.url, { maxBytes: 64 << 20, maxMs: 60_000, spoolDir, memoryBytes: 1 << 20 }, log);
    const got = await fetchPack(port);
    expect(got.status === 200 && got.ended === 'end' && got.bytes < BIG.length).toBe(false);
    expect(got.ended).not.toBe('hang');
    expect(got.status).not.toBe(200);
    expect(up.hits).toHaveLength(3);
    expect(log.at(-1)).toBe('error: the pack spool failed: ENOSPC: no space left on device, write (3 attempts)');
    await gone(spoolDir);
  });
});

describe('VIBEM_GIT_PROXY_SPOOL_MB (VM-1716)', () => {
  it('defaults to 512 MiB, 0 or junk turns spooling off, values are capped at 1 GiB', async () => {
    const { uploadPackSpoolMb } = await import('./read-proxy.js');
    expect(uploadPackSpoolMb({})).toBe(512);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '0' })).toBe(0);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: 'x' })).toBe(0);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '200' })).toBe(200);
    expect(uploadPackSpoolMb({ VIBEM_GIT_PROXY_SPOOL_MB: '5000' })).toBe(1024);
  });

  it('takes at most an eighth of the free disk; unknown free space keeps the limit (VM-2236)', async () => {
    const { spoolLimitBytes } = await import('./read-proxy.js');
    expect(spoolLimitBytes(512, '/x', () => 100 * 2 ** 30)).toBe(512 << 20);
    expect(spoolLimitBytes(512, '/x', () => 2 ** 30)).toBe(128 << 20);
    const unknown = () => {
      throw new Error('ENOSYS');
    };
    expect(spoolLimitBytes(1024, '/x', unknown)).toBe(2 ** 30);
    // The real call, for a directory that does not exist yet.
    expect(spoolLimitBytes(1, join(tmpdir(), 'not', 'there'))).toBeGreaterThan(0);
  });
});

describe('VIBEM_GIT_PROXY_IDLE_S (VM-1716)', () => {
  it('defaults to 30 s; junk or 0 keeps the default', async () => {
    const { upstreamIdleMs } = await import('./read-proxy.js');
    expect(upstreamIdleMs({})).toBe(30_000);
    expect(upstreamIdleMs({ VIBEM_GIT_PROXY_IDLE_S: '0' })).toBe(30_000);
    expect(upstreamIdleMs({ VIBEM_GIT_PROXY_IDLE_S: 'x' })).toBe(30_000);
    expect(upstreamIdleMs({ VIBEM_GIT_PROXY_IDLE_S: '45' })).toBe(45_000);
  });
});
