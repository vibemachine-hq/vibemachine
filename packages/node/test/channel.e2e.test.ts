// Node channel e2e (task 30, SPEC §3.3): join token → node token, hello/heartbeat over the real WS to a real master,
// visible in GET /nodes; master restart → the node reconnects; protocol mismatch → cordoned; join token single use.
import type { Node } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, joinMaster, nodeHello, nodeMain, type AgentState } from '../src/index.js';

type App = Awaited<ReturnType<typeof buildApp>>;
/** Each test takes the next free port: fetch keeps idle connections to a closed master's port in its pool. */
let lastPort = 3100;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function master(db: MasterDatabase, tokens: TokenService, port?: number): Promise<{ app: App; url: string }> {
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  let p = port ?? (await freeTestPort(lastPort >= 3119 ? 3101 : lastPort + 1));
  for (;;) {
    try {
      await app.listen({ port: p, host: '127.0.0.1' });
      break;
    } catch (err) {
      if (port !== undefined || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p >= 3119) throw err;
      p = await freeTestPort(p + 1);
    }
  }
  lastPort = p;
  return { app, url: `http://127.0.0.1:${p}` };
}

async function setup() {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  let m = await master(db, tokens);
  cleanups.push(async () => {
    await m.app.close();
    db.close();
  });
  const call = async <T>(method: string, path: string, body?: unknown, token: string | null = owner) => {
    const res = await fetch(`${m.url}/api/v1${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const restart = async () => {
    const port = Number(new URL(m.url).port);
    await m.app.close();
    m = await master(db, tokens, port);
  };
  return {
    db,
    tokens,
    owner,
    call,
    restart,
    get url() {
      return m.url;
    },
    get app() {
      return m.app;
    },
  };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('node join and channel (task 30)', () => {
  it('joins with a single-use join token, connects, heartbeats and reconnects after a master restart', async () => {
    const t = await setup();
    const jt = await t.call<{ secret: string; token: { scope: string; expires_at: string } }>('POST', '/nodes/tokens', {
      name: 'pi',
    });
    expect(jt.status).toBe(201);
    expect(jt.body.token.scope).toBe('join');
    expect(jt.body.token.expires_at).toBeTruthy();
    // Only the owner creates join tokens.
    const ctl = t.tokens.create({ scope: 'controller:global' }).secret;
    expect((await t.call('POST', '/nodes/tokens', {}, ctl)).status).toBe(403);

    const joined = await joinMaster({
      master: t.url,
      joinToken: jt.body.secret,
      name: 'pi-1',
      hello: nodeHello({ arch: 'arm64' }),
    });
    expect(joined.node).toMatchObject({ name: 'pi-1', arch: 'arm64', status: 'ready', vibem_version: '0.0.0' });
    expect(joined.heartbeat_interval_ms).toBe(10_000);
    // Single use.
    await expect(
      joinMaster({ master: t.url, joinToken: jt.body.secret, name: 'pi-2', hello: nodeHello() }),
    ).rejects.toMatchObject({ status: 401 });
    // The node token is not an API token for anything else.
    expect((await t.call('GET', '/projects', undefined, joined.token)).status).toBe(403);
    expect((await t.call('GET', '/nodes', undefined, null)).status).toBe(401);

    const states: AgentState[] = [];
    let beats = 0;
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'arm64' }),
      heartbeat: () => {
        beats++;
        return { cpu: 12, load: [0.5, 0.4, 0.3], ram: { total_mb: 8000, free_mb: 5000 }, running_runs: [] };
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
      onState: (s) => states.push(s),
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected' && beats > 0);
    expect(agent.nodeId).toBe(joined.node.id);
    await until(async () => (await t.call<Node>('GET', '/nodes/pi-1')).body.last_heartbeat?.cpu === 12);
    const shown = await t.call<Node>('GET', `/nodes/${joined.node.id}`);
    expect(shown.body.last_heartbeat).toMatchObject({ cpu: 12, ram: { total_mb: 8000, free_mb: 5000 } });
    expect(shown.body.last_heartbeat?.at).toBeTruthy();
    const listed = await t.call<{ items: Node[] }>('GET', '/nodes');
    expect(listed.body.items.map((n) => n.name)).toEqual(['pi-1']);
    // Heartbeats do not bump the concurrency version.
    const v = shown.body.version;
    expect((await t.call<Node>('GET', '/nodes/pi-1')).body.version).toBe(v);

    await t.restart();
    await until(() => agent.connections >= 2);
    expect(states).toContain('waiting');
    expect(agent.state).toBe('connected');
    expect(t.app.nodes?.connected(joined.node.id)).toBe(true);
  });

  it('marks silent nodes unreachable and back to ready on reconnect; re-joining replaces the node token', async () => {
    const t = await setup();
    const join = async (name: string) =>
      joinMaster({
        master: t.url,
        joinToken: (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret,
        name,
        hello: nodeHello(),
      });
    const first = await join('n1');
    // Never connected: the sweep marks it unreachable.
    expect(t.app.nodes?.sweep().map((n) => n.name)).toEqual(['n1']);
    expect((await t.call<Node>('GET', '/nodes/n1')).body.status).toBe('unreachable');
    const agent = new NodeAgent({ master: t.url, token: first.token, hello: () => nodeHello(), heartbeat: () => ({}) });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(async () => (await t.call<Node>('GET', '/nodes/n1')).body.status === 'ready');
    agent.stop();

    const again = await join('n1');
    expect(again.node.id).toBe(first.node.id);
    expect((await t.call('GET', '/nodes', undefined, first.token)).status).toBe(401);
    expect((await t.call<{ items: Node[] }>('GET', '/nodes')).body.items).toHaveLength(1);
  });

  it('cordons a node with another protocol version and the agent stops reconnecting', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const joined = await joinMaster({ master: t.url, joinToken: jt, name: 'old', hello: nodeHello() });
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello({ proto: 99 }),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'incompatible');
    expect((await t.call<Node>('GET', '/nodes/old')).body.status).toBe('cordoned');
  });

  it('rejects non-node tokens on the channel and bad join requests', async () => {
    const t = await setup();
    const ws = new WebSocket(`${t.url.replace('http', 'ws')}/api/v1/nodes/ws`, {
      headers: { authorization: `Bearer ${t.owner}` },
    } as never);
    const outcome = await new Promise<string>((resolve) => {
      ws.onerror = () => resolve('error');
      ws.onopen = () => resolve('open');
    });
    expect(outcome).toBe('error');
    expect(
      (await t.call('POST', '/nodes/join', { token: 'vm_nope', name: 'x', hello: nodeHello() }, null)).status,
    ).toBe(401);
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    expect(
      (await t.call('POST', '/nodes/join', { token: jt, name: 'bad name', hello: nodeHello() }, null)).status,
    ).toBe(400);
    // A run/controller token is not a join token.
    const ctl = t.tokens.create({ scope: 'controller:global' }).secret;
    expect((await t.call('POST', '/nodes/join', { token: ctl, name: 'x', hello: nodeHello() }, null)).status).toBe(401);
  });

  it('vibem-node join stores the node token 0600 and run connects until stopped', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const { mkdtemp, readFile, stat, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/vibem-node-`);
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      VIBEM_NODE_CONFIG: `${dir}/node.json`,
      VIBEM_JOIN_TOKEN: jt,
      VIBEM_NODE_DATA: `${dir}/data`,
      VIBEM_NODE_SPOOL_DIR: `${dir}/spool`,
    };
    const io = { env, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    expect(await nodeMain(['join', '--master', t.url, '--name', 'cli-node'], io)).toBe(0);
    expect(out[0]).toMatch(/^joined cli-node {2}[0-9A-Z]{26}/);
    expect((await stat(`${dir}/node.json`)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(`${dir}/node.json`, 'utf8'))).toMatchObject({ master: t.url, name: 'cli-node' });
    expect(await nodeMain(['join', '--master', t.url], { ...io, env: { VIBEM_NODE_CONFIG: `${dir}/x.json` } })).toBe(2);

    let stop!: () => void;
    const stopSignal = new Promise<void>((r) => (stop = r));
    let agent: NodeAgent | undefined;
    const running = nodeMain(['run'], { ...io, stopSignal, onAgent: (a) => (agent = a) });
    await until(() => agent?.state === 'connected');
    stop();
    expect(await running).toBe(0);
    expect((await stat(`${dir}/data/accounts`)).mode & 0o777).toBe(0o700); // data dir created (task 210)
    expect(await nodeMain(['run'], { ...io, env: { VIBEM_NODE_CONFIG: `${dir}/missing.json` } })).toBe(1);
  });
});
