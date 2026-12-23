// Master → node → session tunnel (task 158): a real master, a real node agent whose tunnel resolver points at a local
// target server (standing in for a run container), HTTP and WebSocket through `/api/v1/preview/<run>/<port>/`.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir } from '@vibem/node';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { startLocalNode } from '../src/nodes/local.js';
import { buildApp } from '../src/app.js';
import type { DnsResolver } from '../src/preview/host.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';
import { neutralProbe } from './neutral-probe.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function listen(server: Server, from: number): Promise<number> {
  for (let port = await freeTestPort(from); ; port = await freeTestPort(port + 1)) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return (server.address() as AddressInfo).port;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
    }
  }
}

const BIG = randomBytes(6 * 1024 * 1024);

/** The app inside the "run": echoes requests, serves a big body, sets cookies and redirects, echoes WebSockets. */
async function targetServer() {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(BIG);
      return;
    }
    if (req.url === '/login') {
      res.writeHead(302, {
        location: '/home',
        'set-cookie': ['app=1; Path=/; HttpOnly', 'vibem_session=evil; Path=/', 'other=2; Domain=example.com'],
      });
      res.end();
      return;
    }
    const hash = createHash('sha256');
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      hash.update(c);
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-app': 'yes' });
      res.end(
        JSON.stringify({ method: req.method, url: req.url, headers: req.headers, size, sha256: hash.digest('hex') }),
      );
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    if (req.url === '/speaks-first') for (const n of [1, 2, 3]) ws.send(`hello ${n}`);
    ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
  });
  const port = await listen(server, 3112);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { port, seen };
}

/** `local`: the node is the in-process node of a master+node master (`startLocalNode`, task 254). */
async function setup(
  opts: { local?: { dataDir: NodeDataDir }; previewHost?: string; publicHosts?: string; resolver?: DnsResolver } = {},
) {
  const target = await targetServer();
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      ...(opts.previewHost ? { VIBEM_PREVIEW_HOST: opts.previewHost } : {}),
      ...(opts.publicHosts ? { VIBEM_PUBLIC_HOSTS: opts.publicHosts } : {}),
    }),
    ...(opts.resolver ? { previewResolver: opts.resolver } : {}),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const port = await listen(app.server, target.port + 1);
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const tunnel = (_runId: string, p: number) => Promise.resolve({ host: '127.0.0.1', port: p === 9 ? 1 : target.port });
  let nodeId: string;
  if (opts.local) {
    const local = startLocalNode({
      probe: neutralProbe,
      nodes: app.nodes!,
      url,
      name: 'pi',
      dataDir: opts.local.dataDir,
      env: {},
      tunnel,
      diskUsage: () =>
        Promise.resolve({
          measured_at: new Date().toISOString(),
          images_mb: 0,
          caches_mb: 0,
          workspaces_mb: 0,
          total_mb: 0,
          runs: {},
        }),
      inventory: () =>
        Promise.resolve({
          collected_at: new Date().toISOString(),
          containers: [],
          images: [],
          volumes: [],
          networks: [],
          truncated: false,
          error: null,
        }),
      dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }) as never,
      initialBackoffMs: 20,
    });
    cleanups.push(() => local.stop());
    nodeId = local.node.id;
    await until(() => local.agent.state === 'connected');
  } else {
    const jt = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      tunnel,
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    nodeId = joined.node.id;
    await until(() => agent.state === 'connected');
  }
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  // Port 3000 maps to the target, 9 to a closed port; 4000 is not allowed.
  db.repos.projects.update(project.id, { config_overrides: { preview: { ports: [3000, 9] } } });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: nodeId,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  const preview = `${url}/api/v1/preview/${run.id}`;
  const call = (path: string, init: RequestInit = {}, token: string | null = owner) =>
    fetch(`${preview}${path}`, {
      ...init,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string>) },
      redirect: 'manual',
    });
  return { app, db, tokens, owner, url, port, run, project, target, call, preview, nodeId };
}

async function openWs(url: string, headers: Record<string, string>) {
  const socket = new WebSocket(url, { headers });
  const messages: string[] = [];
  socket.on('message', (data: Buffer) => messages.push(data.toString()));
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  cleanups.push(() => socket.terminate());
  return { socket, messages, closed };
}

describe('tunnel previews (task 158)', () => {
  it('proxies HTTP with the owner credentials stripped and the sandbox CSP added', async () => {
    const t = await setup();
    const res = await t.call('/3000/some/page?q=1', { headers: { cookie: 'vibem_session=secret; theme=dark' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
    expect(res.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(res.headers.get('x-app')).toBe('yes');
    const body = (await res.json()) as { method: string; url: string; headers: Record<string, string> };
    expect(body.method).toBe('GET');
    expect(body.url).toBe('/some/page?q=1');
    expect(body.headers.authorization).toBeUndefined();
    expect(body.headers.cookie).toBe('theme=dark');
    expect(body.headers['x-forwarded-prefix']).toBe(`/api/v1/preview/${t.run.id}/3000`);
    // The bare prefix works too.
    expect(((await (await t.call('/3000')).json()) as { url: string }).url).toBe('/');
  });

  it('confines cookies and redirects to the preview prefix', async () => {
    const t = await setup();
    const res = await t.call('/3000/login');
    expect(res.status).toBe(302);
    const prefix = `/api/v1/preview/${t.run.id}/3000`;
    expect(res.headers.get('location')).toBe(`${prefix}/home`);
    expect(res.headers.getSetCookie()).toEqual([`app=1; Path=${prefix}/; HttpOnly`, `other=2; Path=${prefix}/`]);
  });

  it('streams large request and response bodies through the flow-controlled tunnel', async () => {
    const t = await setup();
    const upload = randomBytes(3 * 1024 * 1024);
    const res = await t.call('/3000/upload', {
      method: 'POST',
      body: upload,
      headers: { 'content-type': 'application/octet-stream' },
    });
    const echo = (await res.json()) as { size: number; sha256: string; method: string };
    expect(echo).toMatchObject({
      method: 'POST',
      size: upload.length,
      sha256: createHash('sha256').update(upload).digest('hex'),
    });
    const json = await t.call('/3000/form', {
      method: 'PUT',
      body: JSON.stringify({ a: 1 }),
      headers: { 'content-type': 'application/json' },
    });
    expect(((await json.json()) as { size: number }).size).toBe(7);
    const big = await t.call('/3000/big');
    const got = Buffer.from(await big.arrayBuffer());
    expect(got.length).toBe(BIG.length);
    expect(createHash('sha256').update(got).digest('hex')).toBe(createHash('sha256').update(BIG).digest('hex'));
  }, 30_000);

  it('relays WebSockets (text and binary) both ways', async () => {
    const t = await setup();
    const ws = new WebSocket(`${t.preview.replace('http', 'ws')}/3000/socket`, {
      headers: { authorization: `Bearer ${t.owner}` },
    });
    const messages: { data: string; binary: boolean }[] = [];
    ws.on('message', (data, isBinary) =>
      messages.push({ data: Buffer.from(data as Buffer).toString('hex'), binary: isBinary }),
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send('hello');
    ws.send(Buffer.from([1, 2, 3]));
    await until(() => messages.length === 2);
    expect(messages).toEqual([
      { data: Buffer.from('hello').toString('hex'), binary: false },
      { data: '010203', binary: true },
    ]);
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.close(1000);
    expect(await closed).toBe(1000);
  });

  it('the browser gets what the app sends on connect (VM-2356)', async () => {
    const t = await setup();
    for (let n = 0; n < 10; n++) {
      const ws = await openWs(`${t.preview.replace('http', 'ws')}/3000/speaks-first`, {
        authorization: `Bearer ${t.owner}`,
      });
      ws.socket.send('x');
      await until(() => ws.messages.includes('x'));
      expect(ws.messages).toEqual(['hello 1', 'hello 2', 'hello 3', 'x']);
      ws.socket.close();
    }
  });

  it('a relayed WebSocket ends with the login that opened it (VM-2229)', async () => {
    const t = await setup();
    const login = t.tokens.create({ scope: 'owner' });
    const ws = await openWs(`${t.preview.replace('http', 'ws')}/3000/socket`, {
      authorization: `Bearer ${login.secret}`,
    });
    ws.socket.send('before');
    await until(() => ws.messages.length === 1);
    t.db.repos.apiTokens.delete(login.token.id);
    ws.socket.send('after');
    expect(await ws.closed).toBe(4401);
    expect(ws.messages).toEqual(['before']);
  });

  it('refuses anonymous callers, other scopes, ports outside preview.ports and inactive runs', async () => {
    const t = await setup();
    expect((await t.call('/3000/', {}, null)).status).toBe(401);
    expect((await t.call('/3000/', {}, t.tokens.create({ scope: `controller:${t.project.id}` }).secret)).status).toBe(
      403,
    );
    const port = await t.call('/4000/');
    expect(port.status).toBe(403);
    expect(await port.text()).toMatch(/port 4000 is not in preview.ports/);
    expect((await t.call('/0/')).status).toBe(400);
    expect(
      (
        await fetch(`${t.url}/api/v1/preview/01J00000000000000000000000/3000/`, {
          headers: { authorization: `Bearer ${t.owner}` },
        })
      ).status,
    ).toBe(404);
    // Nothing listens on the target port: 502 from the node.
    expect((await t.call('/9/')).status).toBe(502);
    t.db.repos.runs.update(t.run.id, { status: 'succeeded' });
    expect((await t.call('/3000/')).status).toBe(409);
  });
});

describe('uploads that are still arriving when the target fails (VM-2338)', () => {
  /** An upload in two parts; the second one is sent only after `between`. */
  const upload = (t: Awaited<ReturnType<typeof setup>>, port: number, between: (first: Promise<unknown>) => unknown) =>
    new Promise<number | string>((resolve) => {
      const req = httpRequest(
        `${t.preview}/${port}/upload`,
        { method: 'POST', headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/octet-stream' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.end(Buffer.alloc(16 * 1024));
        },
      );
      req.on('error', (err) => resolve(err.message));
      void between(new Promise((sent) => req.write(Buffer.alloc(16 * 1024), sent)));
    });

  it('only the upload fails, before its body is complete; the master goes on', async () => {
    const t = await setup();
    const fatal: unknown[] = [];
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const onFatal = (err: unknown) => void fatal.push(err);
    process.on('unhandledRejection', onFatal);
    try {
      // Nothing listens on the target port.
      expect(await upload(t, 9, () => undefined)).toBe(502);
      // The app closes the connection once the upload reached it.
      const seen = t.target.seen.length;
      const reset = upload(t, 3000, async (first) => {
        await first;
        await until(() => t.target.seen.length > seen);
        t.target.seen.at(-1)!.socket.destroy();
      });
      expect(await reset).toBe(502);
      expect((await t.call('/3000/page')).status).toBe(200);
      expect(fatal).toEqual([]);
    } finally {
      process.off('unhandledRejection', onFatal);
      for (const l of others) process.on('unhandledRejection', l);
    }
  });
});

describe('in-process node of a master+node master (task 254)', () => {
  it('tunnels previews and wipes its accounts like vibem-node run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-local-node-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    await mkdir(join(dataDir.path('accounts'), 'claude-main', 'claude'), { recursive: true });
    const t = await setup({ local: { dataDir } });

    const res = await t.call('/3000/page');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toBe('/page');

    const wiped = await t.app.nodes!.wipeAccounts(t.nodeId);
    expect(wiped).toMatchObject({ removed: ['claude-main'], busy: [] });
    expect(await readdir(dataDir.path('accounts'))).toEqual([]);
  });
});

/** A raw HTTP request to the master with any Host header (fetch does not let us set Host). */
function raw(
  port: number,
  host: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: { host, ...init.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

describe('per-run preview origins (task 253)', () => {
  it('default <master ip>.sslip.io; config preview.host overrides it or turns origins off (task 271)', async () => {
    const lookups: string[] = [];
    let answer: string[] = ['10.0.1.140'];
    const t = await setup({
      publicHosts: '10.0.1.140',
      resolver: (host) => (
        lookups.push(host),
        answer.length ? Promise.resolve(answer) : Promise.reject(new Error('ENOTFOUND'))
      ),
    });
    const open = async () =>
      (
        await fetch(`${t.url}/api/v1/preview-open/${t.run.id}/3000`, {
          headers: { authorization: `Bearer ${t.owner}` },
          redirect: 'manual',
        })
      ).headers.get('location')!;
    const api = async (method: string, path: string, body?: object) => {
      const res = await fetch(`${t.url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${t.owner}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect(new URL(await open()).host).toBe(`${t.run.id.toLowerCase()}-3000.10-0-1-140.sslip.io:${t.port}`);
    expect((await api('GET', '/settings/preview')).body).toEqual({
      suffix: '10-0-1-140.sslip.io',
      source: 'default',
      master_ip: '10.0.1.140',
    });
    const ok = (await api('POST', '/settings/preview/check-dns')).body as Record<string, unknown>;
    expect(ok).toMatchObject({ ok: true, addresses: ['10.0.1.140'], expected: ['10.0.1.140'] });
    expect(lookups[0]).toMatch(/^[0-9a-f]{26}-1\.10-0-1-140\.sslip\.io$/);

    // An own wildcard domain: used for links; Check DNS reports a record pointing elsewhere and a missing one.
    expect((await api('PATCH', '/config', { preview: { host: 'preview.vibem.lan' } })).status).toBe(200);
    expect(new URL(await open()).host).toBe(`${t.run.id.toLowerCase()}-3000.preview.vibem.lan:${t.port}`);
    answer = ['10.0.0.9'];
    expect((await api('POST', '/settings/preview/check-dns')).body).toMatchObject({
      source: 'config',
      ok: false,
      message: expect.stringContaining('not the master (10.0.1.140)'),
    });
    answer = [];
    expect((await api('POST', '/settings/preview/check-dns')).body).toMatchObject({
      ok: false,
      message: expect.stringContaining('does not resolve'),
    });
    expect((await api('PATCH', '/config', { preview: { host: 'Not A Host' } })).status).toBe(400);

    // off: back to the sandboxed path mode.
    await api('PATCH', '/config', { preview: { host: 'off' } });
    expect(await open()).toBe(`/api/v1/preview/${t.run.id}/3000/`);
    expect((await api('POST', '/settings/preview/check-dns')).body).toMatchObject({ source: 'off', ok: false });
  });

  it('token → host-only cookie → unsandboxed proxy; the preview host never reaches the API', async () => {
    const t = await setup({ previewHost: 'preview.test' });
    const open = await fetch(`${t.url}/api/v1/preview-open/${t.run.id}/3000`, {
      headers: { authorization: `Bearer ${t.owner}` },
      redirect: 'manual',
    });
    expect(open.status).toBe(302);
    const location = new URL(open.headers.get('location')!);
    const host = `${t.run.id.toLowerCase()}-3000.preview.test:${t.port}`;
    expect(location.host).toBe(host);
    expect(location.pathname).toBe('/__vibem_preview');
    // Anonymous callers cannot mint links.
    expect((await fetch(`${t.url}/api/v1/preview-open/${t.run.id}/3000`, { redirect: 'manual' })).status).toBe(401);

    const login = await raw(t.port, host, `${location.pathname}${location.search}`);
    expect(login.status).toBe(302);
    expect(login.headers.location).toBe('/');
    const setCookie = login.headers['set-cookie']![0]!;
    expect(setCookie).toMatch(/^vibem_preview=[\w-]+; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(setCookie).not.toMatch(/domain/i);
    const cookie = setCookie.split(';')[0]!;
    // Single use.
    expect((await raw(t.port, host, `${location.pathname}${location.search}`)).status).toBe(401);

    // The app is served as it is: no sandbox, no prefix; its own fetch to its backend carries its cookies.
    const page = await raw(t.port, host, '/app/page?x=1', { headers: { cookie: `${cookie}; app=1` } });
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toBeUndefined();
    const echo = JSON.parse(page.body) as { url: string; headers: Record<string, string> };
    expect(echo.url).toBe('/app/page?x=1');
    expect(echo.headers.cookie).toBe('app=1');
    const api = await raw(t.port, host, '/api/items', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(JSON.parse(api.body)).toMatchObject({ method: 'POST', url: '/api/items', size: 7 });
    // Redirects and cookies of the app need no rewriting on its own origin.
    const redirect = await raw(t.port, host, '/login', { headers: { cookie } });
    expect(redirect.headers.location).toBe('/home');

    // No cookie, or a cookie for another port: refused.
    expect((await raw(t.port, host, '/app/page')).status).toBe(401);
    // Without a preview session, an unknown run, a port outside preview.ports and an allowed port all get the same
    // 401 — nothing about runs or the project's ports leaks (task 263).
    const anonymous = await Promise.all(
      [`${'0'.repeat(26)}-3000`, `${t.run.id.toLowerCase()}-9999`, `${t.run.id.toLowerCase()}-3000`].map((h) =>
        raw(t.port, `${h}.preview.test:${t.port}`, '/'),
      ),
    );
    expect(anonymous.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(new Set(anonymous.map((r) => r.body)).size).toBe(1);
    const badToken = await raw(t.port, `${'0'.repeat(26)}-3000.preview.test:${t.port}`, '/__vibem_preview?token=x');
    expect(badToken.status).toBe(401);
    expect(badToken.body).toBe(anonymous[0]!.body);
    expect(
      (await raw(t.port, `${t.run.id.toLowerCase()}-9.preview.test:${t.port}`, '/', { headers: { cookie } })).status,
    ).toBe(401);
    // The preview host never reaches the API, even with the owner's token.
    for (const path of ['/api/v1/health', '/api/v1/auth/me', `/api/v1/preview/${t.run.id}/3000/`]) {
      const res = await raw(t.port, host, path, { headers: { authorization: `Bearer ${t.owner}`, cookie } });
      expect(res.status, path).toBe(404);
    }
    // The master's own host is unaffected.
    expect((await fetch(`${t.url}/api/v1/health`)).status).toBe(200);
  });

  it('a preview origin ends with the login that opened it: page, WebSocket and an unused link (VM-2229)', async () => {
    const t = await setup({ previewHost: 'preview.test' });
    const login = t.tokens.create({ scope: 'owner' });
    const host = `${t.run.id.toLowerCase()}-3000.preview.test:${t.port}`;
    const link = async () => {
      const res = await fetch(`${t.url}/api/v1/preview-open/${t.run.id}/3000`, {
        headers: { authorization: `Bearer ${login.secret}` },
        redirect: 'manual',
      });
      const to = new URL(res.headers.get('location')!);
      return `${to.pathname}${to.search}`;
    };
    const cookie = (await raw(t.port, host, await link())).headers['set-cookie']![0]!.split(';')[0]!;
    const unused = await link();
    expect((await raw(t.port, host, '/', { headers: { cookie } })).status).toBe(200);
    const ws = await openWs(`ws://127.0.0.1:${t.port}/socket`, { host, cookie });
    ws.socket.send('before');
    await until(() => ws.messages.length === 1);

    t.db.repos.apiTokens.delete(login.token.id);
    ws.socket.send('after');
    expect(await ws.closed).toBe(4401);
    expect(ws.messages).toEqual(['before']);
    expect((await raw(t.port, host, '/', { headers: { cookie } })).status).toBe(401);
    expect((await raw(t.port, host, unused)).status).toBe(401);
  });
});
