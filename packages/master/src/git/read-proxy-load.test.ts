// Git proxy load (task VM-857): pack transfers are streamed both ways (the client gets the first bytes of an answer
// while the upstream still holds the rest, and the upstream gets the first bytes of a request body before the client
// sent all of it), take a slot of the limiter (more wait in order, a full queue or a too long wait gets a busy message git prints)
// and are cut after the operation timeout. A scripted plain-HTTP upstream stands in for the git server; one test runs
// real `git clone`s against the built-in provider's server.
import { execFile } from 'node:child_process';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import type { Run } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import { Redactor } from '../redact.js';
import { RunLogService, runLogText } from '../runs/run-log.js';
import { GitProxyLimiter, type GitProxyLimits } from './proxy-limiter.js';
import { GitProxyTracer, TRACE_MAX_LINES, TRACE_WINDOW_MS } from './proxy-trace.js';
import { GitReadProxy, registerGitReadProxy } from './read-proxy.js';

const RUN = '01RUN0000000000000000000001';
let tmp: string;
let servers: { close(): unknown }[] = [];
let limits: GitProxyLimits;
let limiter: GitProxyLimiter;
let proxy: GitReadProxy;
let token: string;
let front: string;

/** The scripted upstream: each POST waits until the test releases it, then streams `size` bytes. */
let upstreamPosts: {
  req: IncomingMessage;
  firstBody: Promise<number>;
  /** Answers with `size` bytes: the first KiB at once, the rest after `hold`. */
  release(size: number, hold?: Promise<void>, status?: number): void;
}[] = [];

async function listenFastify(build: () => FastifyInstance): Promise<number> {
  return listenOnTestPort(async (p) => {
    const app = build();
    try {
      await app.listen({ port: p, host: '127.0.0.1' });
    } catch (err) {
      await app.close().catch(() => undefined);
      throw err;
    }
    servers.push(app);
  });
}

/** The run trace lines of the proxy (VM-1570): `<run> <state> <detail>`. */
let traced: string[] = [];

async function startProxy(upstreamUrl: string, runId = RUN, sink?: GitProxyTracer): Promise<void> {
  proxy = new GitReadProxy();
  token = proxy.issue(runId, 'project').token;
  const tracer = sink ?? new GitProxyTracer((run, state, detail) => traced.push(`${run} ${state} ${detail}`));
  const port = await listenFastify(() => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      { resolve: async ({ repo }) => ({ url: `${upstreamUrl}/${repo}.git`, project: 'shop' }) },
      undefined,
      undefined,
      undefined,
      limiter,
      undefined,
      tracer,
    );
    return app;
  });
  front = `http://127.0.0.1:${port}/git-proxy`;
}

async function startScriptedUpstream(): Promise<string> {
  let server: Server | undefined;
  const port = await listenOnTestPort(
    (p) =>
      new Promise<void>((resolve, reject) => {
        const s = createServer((req, res) => {
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
            res.end('001e# service=git-upload-pack\n0000');
            return;
          }
          let first: (n: number) => void = () => undefined;
          const firstBody = new Promise<number>((r) => (first = r));
          req.once('data', (c: Buffer) => first(c.length));
          req.resume();
          upstreamPosts.push({
            req,
            firstBody,
            release: (size, hold, status = 200) => {
              res.writeHead(status, { 'content-type': 'application/x-git-upload-pack-result' });
              res.write(Buffer.alloc(Math.min(size, 1024), 1));
              let left = size - Math.min(size, 1024);
              const pump = () => {
                while (left > 0) {
                  const n = Math.min(left, 64 * 1024);
                  left -= n;
                  if (!res.write(Buffer.alloc(n, 2))) return void res.once('drain', pump);
                }
                res.end();
              };
              void (hold ?? Promise.resolve()).then(() => setImmediate(pump));
            },
          });
        });
        s.once('error', reject);
        s.listen(p, '127.0.0.1', () => {
          server = s;
          resolve();
        });
      }),
  );
  servers.push({ close: () => server?.close() });
  return `http://127.0.0.1:${port}`;
}

const auth = () => `Basic ${Buffer.from(`vibem-run:${token}`).toString('base64')}`;

/** A POST to the proxy; resolves when headers arrive, with the body as it streams. */
function post(repo: string, body?: { first: Buffer; rest: () => Promise<Buffer> }) {
  return new Promise<{ status: number; res: IncomingMessage }>((resolve, reject) => {
    const req = httpRequest(
      `${front}/${repo}.git/git-upload-pack`,
      { method: 'POST', headers: { authorization: auth(), 'content-type': 'application/x-git-upload-pack-request' } },
      (res) => resolve({ status: res.statusCode ?? 0, res }),
    );
    req.on('error', reject);
    if (!body) return void req.end('0000');
    req.write(body.first);
    void body.rest().then((b) => req.end(b));
  });
}

const readAll = async (res: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-proxy-load-'));
  servers = [];
  upstreamPosts = [];
  traced = [];
  limits = { maxActive: 1, maxQueued: 1, queueWaitMs: 5000, opTimeoutMs: 60_000 };
  limiter = new GitProxyLimiter(() => limits);
});

afterEach(async () => {
  for (const s of servers) await s.close();
  await rm(tmp, { recursive: true, force: true });
});

// These suites test the streamed path (VM-857, VM-1570): fetch packs are spooled and retried by default since VM-1716
// (read-proxy-upload-pack.test.ts), VIBEM_GIT_PROXY_SPOOL_MB=0 streams them as before.
let spoolBefore: string | undefined;
beforeAll(() => {
  spoolBefore = process.env.VIBEM_GIT_PROXY_SPOOL_MB;
  process.env.VIBEM_GIT_PROXY_SPOOL_MB = '0';
});
afterAll(() => {
  if (spoolBefore === undefined) delete process.env.VIBEM_GIT_PROXY_SPOOL_MB;
  else process.env.VIBEM_GIT_PROXY_SPOOL_MB = spoolBefore;
});

describe('git proxy streaming (VM-857)', () => {
  it('passes the first bytes of an answer on while the upstream still holds the rest, and counts them', async () => {
    await startProxy(await startScriptedUpstream());
    const pending = post('code');
    await until(() => upstreamPosts.length === 1);
    let go: () => void = () => undefined;
    upstreamPosts[0]!.release(8 << 20, new Promise<void>((r) => (go = r)));
    const { status, res } = await pending;
    expect(status).toBe(200);
    let received = 0;
    const firstArrived = new Promise<void>((r) => res.once('data', () => r()));
    res.on('data', (c: Buffer) => (received += c.length));
    const ended = new Promise<void>((r) => res.on('end', () => r()));
    // The client sees the first KiB while the upstream still holds the 8 MiB rest: nothing is collected first.
    await firstArrived;
    expect(received).toBe(1024);
    go();
    await ended;
    expect(received).toBe(8 << 20);
    await until(() => limiter.stats().active === 0);
    const stats = limiter.stats();
    expect(stats.totals.served).toBe(1);
    expect(stats.bytes_down).toBe(8 << 20);
  });

  it('streams a request body upstream before the client finished sending it', async () => {
    await startProxy(await startScriptedUpstream());
    let finish: (b: Buffer) => void = () => undefined;
    const rest = new Promise<Buffer>((r) => (finish = r));
    const pending = post('code', {
      first: Buffer.from('0032want 1111111111111111111111111111111111111111\n'),
      rest: () => rest,
    });
    await until(() => upstreamPosts.length === 1);
    // The upstream got the first bytes while the client still holds the end of the request.
    expect(await upstreamPosts[0]!.firstBody).toBeGreaterThan(0);
    finish(Buffer.from('00000009done\n'));
    upstreamPosts[0]!.release(10);
    const { res } = await pending;
    expect((await readAll(res)).length).toBe(10);
  });
});

describe('git proxy concurrency limit (VM-857)', () => {
  it('queues operations beyond the limit in order and admits them as slots free up', async () => {
    limits.maxQueued = 5;
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const b = post('b');
    const c = post('c');
    await until(() => limiter.stats().queued === 2);
    const stats = limiter.stats();
    expect(stats.active).toBe(1);
    expect(stats.operations.map((o) => [o.repo, o.state, o.run_id, o.project])).toEqual([
      ['a', 'active', RUN, 'shop'],
      ['b', 'queued', RUN, 'shop'],
      ['c', 'queued', RUN, 'shop'],
    ]);
    expect(upstreamPosts).toHaveLength(1);
    upstreamPosts[0]!.release(100);
    await readAll((await a).res);
    await until(() => upstreamPosts.length === 2);
    expect(upstreamPosts[1]!.req.url).toBe('/b.git/git-upload-pack');
    upstreamPosts[1]!.release(100);
    await readAll((await b).res);
    await until(() => upstreamPosts.length === 3);
    upstreamPosts[2]!.release(100);
    expect((await readAll((await c).res)).length).toBe(100);
    await until(() => limiter.stats().active === 0);
    expect(limiter.stats()).toMatchObject({ active: 0, queued: 0, peak_active: 1, peak_queued: 2 });
    expect(limiter.stats().totals).toMatchObject({ served: 3, queued: 2, rejected_full: 0 });
  });

  it('refuses with 503 and a plain-text busy message once the queue is full, also on the ref advertisement', async () => {
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const b = post('b');
    await until(() => limiter.stats().queued === 1);
    // A pack request gets git's error packet (git prints "remote error: …").
    const c = await post('c');
    expect(c.status).toBe(200);
    expect(c.res.headers['retry-after']).toBe('60');
    expect(c.res.headers['content-type']).toBe('application/x-git-upload-pack-result');
    const text = (await readAll(c.res)).toString();
    expect(text).toMatch(/^[0-9a-f]{4}ERR VibeMachine git proxy is busy/);
    expect(parseInt(text.slice(0, 4), 16)).toBe(Buffer.byteLength(text));
    expect(text).toContain('1 git operation running (git.proxy_max_active = 1), 1 waiting');
    // The ref advertisement: 503 with a plain-text body (git prints "remote: …").
    const refs = await fetch(`${front}/c.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: auth() },
    });
    expect(refs.status).toBe(503);
    expect(refs.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await refs.text()).toContain('VibeMachine git proxy is busy');
    expect(limiter.stats().totals.rejected_full).toBe(1);
    upstreamPosts[0]!.release(1);
    await readAll((await a).res);
    await until(() => upstreamPosts.length === 2);
    upstreamPosts[1]!.release(1);
    expect((await b).status).toBe(200);
  });

  it('refuses an operation that waited longer than the queue wait', async () => {
    limits.queueWaitMs = 100;
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const b = await post('b');
    expect(b.status).toBe(200);
    expect((await readAll(b.res)).toString()).toContain('waited 0 s for a free slot (git.proxy_queue_wait_s)');
    expect(limiter.stats().totals.wait_timeouts).toBe(1);
    upstreamPosts[0]!.release(1);
    await readAll((await a).res);
  });

  it('drops a waiting operation whose client went away', async () => {
    limits.maxQueued = 5;
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const req = httpRequest(`${front}/b.git/git-upload-pack`, { method: 'POST', headers: { authorization: auth() } });
    req.on('error', () => undefined);
    req.end('0000');
    await until(() => limiter.stats().queued === 1);
    req.destroy();
    await until(() => limiter.stats().queued === 0);
    expect(limiter.stats().totals.aborted_waiting).toBe(1);
    upstreamPosts[0]!.release(1);
    await readAll((await a).res);
    await until(() => limiter.stats().active === 0);
    expect(upstreamPosts).toHaveLength(1);
  });

  it('ends an operation after the operation timeout and frees its slot', async () => {
    limits.opTimeoutMs = 150;
    await startProxy(await startScriptedUpstream());
    const a = post('a').catch((err: Error) => ({ status: -1, err }));
    await until(() => upstreamPosts.length === 1);
    const res = await a;
    expect(res.status).toBe(-1);
    await until(() => limiter.stats().active === 0);
    expect(limiter.stats().totals.op_timeouts).toBe(1);
  });

  it('applies a raised limit to waiting operations as soon as a slot frees up', async () => {
    limits.maxQueued = 5;
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const b = post('b');
    const c = post('c');
    await until(() => limiter.stats().queued === 2);
    limits.maxActive = 3;
    upstreamPosts[0]!.release(1);
    await readAll((await a).res);
    await until(() => upstreamPosts.length === 3);
    for (const p of upstreamPosts.slice(1)) p.release(1);
    expect((await b).status).toBe(200);
    expect((await c).status).toBe(200);
  });
});

describe('git proxy limit with real git (VM-857)', () => {
  const run = promisify(execFile);
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const SECRET = 'vbm_upstream-secret';

  it('serves parallel clones one at a time and git prints the busy message when the queue is full', async () => {
    const root = join(tmp, 'git');
    const seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
    await seeder.createRepo({ name: 'code' });
    await seeder.seedFiles({ repo: 'code', files: [{ path: 'README.md', content: '# code\n' }], message: 'seed' });
    const upPort = await listenFastify(() => {
      const app = Fastify();
      registerGitHttp(app, new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' }), (s) =>
        s === SECRET ? { kind: 'owner' } : undefined,
      );
      return app;
    });
    // The proxy authenticates upstream with the master's credential.
    proxy = new GitReadProxy();
    token = proxy.issue(RUN, 'project').token;
    limits.maxQueued = 10;
    const port = await listenFastify(() => {
      const app = Fastify();
      registerGitReadProxy(
        app,
        proxy,
        {
          resolve: async ({ repo }) => ({
            url: `http://127.0.0.1:${upPort}/git/${repo}.git`,
            project: 'shop',
            authorization: `Basic ${Buffer.from(`owner:${SECRET}`).toString('base64')}`,
          }),
        },
        undefined,
        undefined,
        undefined,
        limiter,
      );
      return app;
    });
    const url = `http://vibem-run:${token}@127.0.0.1:${port}/git-proxy/code.git`;
    const clones = await Promise.all(
      [1, 2, 3, 4].map((i) => run('git', ['clone', '-q', url, join(tmp, `c${i}`)], { env: gitEnv }).then(() => i)),
    );
    expect(clones).toEqual([1, 2, 3, 4]);
    const stats = limiter.stats();
    expect(stats.peak_active).toBe(1);
    expect(stats.totals.served).toBeGreaterThanOrEqual(4);
    expect(stats.totals.errors).toBe(0);

    // Busy: git shows the proxy's message, from a full queue (ref advertisement) and after a too long wait (pack
    // request; protocol v2 and v0).
    limits.maxActive = 1;
    limits.maxQueued = 0;
    const held = await limiter.acquire({ run_id: 'other', project: 'shop', repo: 'code', service: 'upload-pack' });
    const clone = (dir: string, ...config: string[]) =>
      run('git', [...config, 'clone', '-q', url, join(tmp, dir)], { env: gitEnv }).then(
        () => '',
        (err: { stderr?: string }) => err.stderr ?? '',
      );
    expect(await clone('busy1')).toContain('remote: VibeMachine git proxy is busy');
    limits.maxQueued = 5;
    limits.queueWaitMs = 200;
    expect(await clone('busy2')).toContain('remote error: VibeMachine git proxy is busy: waited 0 s');
    expect(await clone('busy3', '-c', 'protocol.version=0')).toContain('remote error: VibeMachine git proxy is busy');
    held.release();
  });

  it('git push prints the busy message too (receive-pack: full queue and a too long wait, VM-949)', async () => {
    const root = join(tmp, 'git');
    const seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
    await seeder.createRepo({ name: 'code' });
    await seeder.seedFiles({ repo: 'code', files: [{ path: 'README.md', content: '# code\n' }], message: 'seed' });
    const upPort = await listenFastify(() => {
      const app = Fastify();
      registerGitHttp(app, new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' }), (s) =>
        s === SECRET ? { kind: 'owner' } : undefined,
      );
      return app;
    });
    proxy = new GitReadProxy();
    token = proxy.issue(RUN, 'project', { branch: 'vibem/run-x' }).token;
    const port = await listenFastify(() => {
      const app = Fastify();
      registerGitReadProxy(
        app,
        proxy,
        {
          resolve: async ({ repo }) => ({
            url: `http://127.0.0.1:${upPort}/git/${repo}.git`,
            project: 'shop',
            authorization: `Basic ${Buffer.from(`owner:${SECRET}`).toString('base64')}`,
          }),
        },
        undefined,
        undefined,
        { mayPush: () => true, limits: () => ({ maxBlobBytes: 1 << 20, maxBytes: 8 << 20 }) },
        limiter,
      );
      return app;
    });
    const url = `http://vibem-run:${token}@127.0.0.1:${port}/git-proxy/code.git`;
    const work = join(tmp, 'work');
    await run('git', ['clone', '-q', url, work], { env: gitEnv });
    const git = (...args: string[]) => run('git', ['-C', work, ...args], { env: gitEnv });
    await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
    const push = () =>
      git('push', '-q', 'origin', 'HEAD:refs/heads/vibem/run-x').then(
        () => '',
        (err: { stderr?: string }) => err.stderr ?? '',
      );

    const held = await limiter.acquire({ run_id: 'other', project: 'shop', repo: 'code', service: 'receive-pack' });
    // A full queue: the ref advertisement's plain-text 503.
    limits.maxQueued = 0;
    expect(await push()).toContain('remote: VibeMachine git proxy is busy: 1 git operation running');
    // A too long wait on the pack request: report-status with every ref refused, not a bare ERR packet (which git
    // push printed as "send-pack: protocol error: bad band #69").
    limits.maxQueued = 5;
    limits.queueWaitMs = 200;
    const waited = await push();
    expect(waited).not.toContain('bad band');
    expect(waited).toContain('remote: vibem: VibeMachine git proxy is busy: waited 0 s');
    expect(waited).toMatch(/! \[remote rejected\] HEAD -> vibem\/run-x \(VibeMachine git proxy is busy/);
    held.release();
    // Free again: the push goes through.
    expect(await push()).toBe('');
  });
});

describe("the run's git proxy trace (VM-1570)", () => {
  const mine = () => traced.map((l) => l.slice(RUN.length + 1));

  it('a ref listing, a transfer queued then admitted, and both ends with their bytes', async () => {
    await startProxy(await startScriptedUpstream());
    const refs = await fetch(`${front}/a.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: auth() },
    });
    expect(refs.status).toBe(200);
    await refs.text();
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const b = post('b');
    await until(() => limiter.stats().queued === 1);
    upstreamPosts[0]!.release(3000);
    await readAll((await a).res);
    await until(() => upstreamPosts.length === 2);
    upstreamPosts[1]!.release(10);
    await readAll((await b).res);
    await until(() => traced.length === 5);
    expect(traced.every((l) => l.startsWith(`${RUN} `))).toBe(true);
    expect(mine()).toEqual([
      expect.stringMatching(/^info git proxy a: upload-pack ref listing served: HTTP 200 in \d+ ms$/),
      'info git proxy b: upload-pack queued: position 1, 1 running',
      expect.stringMatching(/^info git proxy a: upload-pack ended: ok after [\d.]+ m?s, 2\.9 KiB down, 4 B up$/),
      expect.stringMatching(/^info git proxy b: upload-pack admitted after waiting [\d.]+ m?s$/),
      expect.stringMatching(/^info git proxy b: upload-pack ended: ok after [\d.]+ m?s, 10 B down, 4 B up$/),
    ]);
    // No token anywhere.
    expect(traced.join('\n')).not.toContain(token);
  });

  it('a client gone while waiting, a full queue and a too long wait', async () => {
    limits.maxQueued = 1;
    limits.queueWaitMs = 300;
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    const req = httpRequest(`${front}/b.git/git-upload-pack`, { method: 'POST', headers: { authorization: auth() } });
    req.on('error', () => undefined);
    req.end('0000');
    await until(() => limiter.stats().queued === 1);
    // The queue is full: refused at once.
    await readAll((await post('c')).res);
    req.destroy();
    await until(() => limiter.stats().queued === 0);
    // Waits longer than git.proxy_queue_wait_s.
    await readAll((await post('d')).res);
    upstreamPosts[0]!.release(1);
    await readAll((await a).res);
    await until(() => mine().some((l) => l.includes('a: upload-pack ended')));
    const lines = mine();
    expect(lines).toContain('info git proxy b: upload-pack queued: position 1, 1 running');
    expect(lines).toContainEqual(
      expect.stringMatching(/^warn git proxy c: upload-pack refused after \d+ ms: the proxy is busy \(queue full\)$/),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^warn git proxy b: upload-pack given up by the client while waiting [\d.]+ m?s for a slot$/,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^warn git proxy d: upload-pack refused after [\d.]+ m?s: waited too long for a slot \(git\.proxy_queue_wait_s\)$/,
      ),
    );
    // Nothing else of b, c or d: no ended line for a transfer that never ran.
    expect(lines.filter((l) => / [bcd]: .*ended/.test(l))).toEqual([]);
  });

  it('a transfer the upstream answers with an error status is no ok one (VM-2959)', async () => {
    await startProxy(await startScriptedUpstream());
    const a = post('a');
    await until(() => upstreamPosts.length === 1);
    upstreamPosts[0]!.release(0, undefined, 408);
    expect((await a).status).toBe(408);
    await readAll((await a).res);
    await until(() => traced.length === 1);
    expect(mine()).toEqual([expect.stringMatching(/^warn git proxy a: upload-pack ended: .*upstream HTTP 408/)]);
  });

  it('an upstream error and a client gone mid-transfer end with their outcome', async () => {
    // Nothing listens on port 1: the upstream connection is refused.
    await startProxy('http://127.0.0.1:1');
    const refs = await fetch(`${front}/a.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: auth() },
    });
    expect(refs.status).toBe(502);
    // git prints it as `remote: …` (VM-3176).
    expect(refs.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await refs.text()).toBe(
      'the master cannot reach the git server 127.0.0.1:1: connect ECONNREFUSED 127.0.0.1:1\n',
    );
    const a = await post('a');
    expect(a.status).toBe(502);
    await readAll(a.res);
    await until(() => traced.length === 3);
    expect(mine()).toEqual([
      expect.stringMatching(
        /^warn git proxy a: upload-pack ref listing failed after \d+ ms: connect ECONNREFUSED 127\.0\.0\.1:1$/,
      ),
      expect.stringMatching(/^warn git proxy a: upload-pack upstream error: connect ECONNREFUSED/),
      expect.stringMatching(
        /^warn git proxy a: upload-pack ended: error \(connect ECONNREFUSED 127\.0\.0\.1:1\) after \d+ ms, 0 B down, \d B up$/,
      ),
    ]);
    // A client that goes away while the answer streams.
    traced = [];
    await startProxy(await startScriptedUpstream());
    const b = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest(
        `${front}/b.git/git-upload-pack`,
        { method: 'POST', headers: { authorization: auth() } },
        resolve,
      );
      req.on('error', reject);
      req.end('0000');
      void until(() => upstreamPosts.length === 1).then(() =>
        upstreamPosts[0]!.release(4 << 20, new Promise(() => undefined)),
      );
    });
    await new Promise((r) => b.once('data', r));
    b.destroy();
    await until(() => traced.length === 2);
    expect(mine()[0]).toMatch(
      /^warn git proxy b: upload-pack ended: client gone after [\d.]+ m?s, 1\.0 KiB down, 4 B up$/,
    );
    // The proxy's own view of it (VM-1716): read from the upstream vs written to the client, queues.
    expect(mine()[1]).toMatch(
      /^warn git proxy b: upload-pack proxy view \(client gone\): upstream 1\.0 KiB read, last read [\d.]+ s ago, answer open, .*; client 1\.0 KiB written, .*send-q /,
    );
  });

  it('an upstream that stalls mid-answer ends it with "upstream stalled" and the proxy view (VM-1716)', async () => {
    const before = process.env.VIBEM_GIT_PROXY_IDLE_S;
    process.env.VIBEM_GIT_PROXY_IDLE_S = '0.3';
    try {
      await startProxy(await startScriptedUpstream());
      const a = post('a');
      await until(() => upstreamPosts.length === 1);
      // 1 KiB, then nothing more on an open connection.
      upstreamPosts[0]!.release(4 << 20, new Promise(() => undefined));
      const { res } = await a;
      const t0 = Date.now();
      const ended = await readAll(res).then(
        () => 'end',
        () => 'error',
      );
      // The answer ends (cut short: git fails at once) instead of waiting for the node's watchdog.
      expect(['end', 'error']).toContain(ended);
      expect(Date.now() - t0).toBeLessThan(3000);
      await until(() => mine().some((l) => l.includes('ended:')));
      expect(mine()).toEqual([
        expect.stringMatching(
          /^warn git proxy a: upload-pack proxy view \(upstream stalled: no bytes for 0\.\d s after 1\.0 KiB\): upstream 1\.0 KiB read, .* — nothing is queued towards the client: the upstream stopped sending$/,
        ),
        expect.stringMatching(/^warn git proxy a: upload-pack upstream error: upstream stalled: no bytes for 0\.\d s/),
        expect.stringMatching(
          /^warn git proxy a: upload-pack ended: error \(upstream stalled: no bytes for 0\.\d s after 1\.0 KiB\) after [\d.]+ m?s, 1\.0 KiB down, 4 B up$/,
        ),
      ]);
    } finally {
      if (before === undefined) delete process.env.VIBEM_GIT_PROXY_IDLE_S;
      else process.env.VIBEM_GIT_PROXY_IDLE_S = before;
    }
  });

  it("goes into the run's system log as step git, without the token", async () => {
    const mdb = memoryDb();
    try {
      const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
      const run = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never) as Run;
      const redactor = new Redactor();
      const log = new RunLogService({ repos: mdb.repos, redact: (t) => redactor.redactString(t) });
      const tracer = new GitProxyTracer(
        (runId, state, detail) => void log.record(runId, { step: 'git', state, source: 'master', detail }),
      );
      await startProxy(await startScriptedUpstream(), run.id, tracer);
      await (
        await fetch(`${front}/code.git/info/refs?service=git-upload-pack`, { headers: { authorization: auth() } })
      ).text();
      const a = post('code');
      await until(() => upstreamPosts.length === 1);
      upstreamPosts[0]!.release(100);
      await readAll((await a).res);
      await until(() => mdb.repos.runLog.list(run.id).length === 2);
      const text = runLogText(mdb.repos.runLog.list(run.id));
      expect(text).toMatch(/git info\s+git proxy code: upload-pack ref listing served: HTTP 200/);
      expect(text).toMatch(/git info\s+git proxy code: upload-pack ended: ok after .*, 100 B down, 4 B up/);
      expect(text).not.toContain(token);
      expect(mdb.repos.runLog.list(run.id).every((e) => e.source === 'master' && e.duration_ms === null)).toBe(true);
    } finally {
      mdb.close();
    }
  });

  it('at most a few lines per run and repo in a window, then one line says the rest is left out', () => {
    let now = 0;
    const lines: string[] = [];
    const t = new GitProxyTracer(
      (run, _state, detail) => lines.push(`${run}: ${detail}`),
      () => now,
    );
    for (let i = 0; i < TRACE_MAX_LINES + 5; i++) t.line('r1', 'code', 'info', `line ${i}`);
    t.line('r1', 'lib', 'info', 'other repo');
    t.line('r2', 'code', 'info', 'other run');
    expect(lines).toHaveLength(TRACE_MAX_LINES + 3);
    expect(lines[TRACE_MAX_LINES]).toBe('r1: git proxy code: more lines left out for 10 min (12 per 10 min)');
    expect(lines.slice(-2)).toEqual(['r1: git proxy lib: other repo', 'r2: git proxy code: other run']);
    now += TRACE_WINDOW_MS;
    t.line('r1', 'code', 'info', 'next window');
    expect(lines.at(-1)).toBe('r1: git proxy code: next window');
    // A failing sink never fails the request.
    const broken = new GitProxyTracer(() => {
      throw new Error('db closed');
    });
    expect(() => broken.line('r1', 'code', 'info', 'x')).not.toThrow();
  });
});
