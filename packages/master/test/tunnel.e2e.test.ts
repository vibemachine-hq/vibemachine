// Master → node → session tunnel (task 158): a real master, a real node agent whose tunnel resolver points at a local
// target server (standing in for a run container), HTTP and WebSocket through `/api/v1/preview/<run>/<port>/`.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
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
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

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
  wss.on('connection', (ws) => ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary })));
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
async function setup(opts: { local?: { dataDir: NodeDataDir } } = {}) {
  const target = await targetServer();
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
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
  return { app, db, tokens, owner, url, run, project, target, call, preview, nodeId };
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
