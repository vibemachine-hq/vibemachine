// stdio "MCP for agents" over the node channel (task VM-1058): a real master and a node agent whose MCP sidecars run on
// a scripted runtime. A run's `POST /integrations/:ref/mcp` reaches the stdio server in a sidecar on the node with the
// credential only in its secret env, read-only filtering and the audit apply, and switching the toggle off stops it.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter, FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import { McpSidecars, NodeAgent, NodeDataDir, joinMaster, nodeCapabilities, nodeHello } from '../src/index.js';

const TOKEN = 'stdio-mcp-credential-abcdef123456';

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

type Msg = { id?: number; method?: string; params?: { name?: string } };
/** Loosely typed JSON answers of the API (an RPC answer or an error). */
type Rpc = {
  id?: number;
  result: { serverInfo?: unknown; tools: { name: string }[]; content: { text: string }[] };
  error: { code: number };
};

describe('stdio MCP for agents over the node channel (VM-1058)', () => {
  it('a run uses the stdio server in a node sidecar; the credential stays out of the run and the container config', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 3), redactor });
    const registry = new ExtensionRegistry().register('adapter', new FakeIntegrationAdapter('fakehub', ['git', 'mcp']));
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor }),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider(),
      extensions: registry,
    });
    let port = await freeTestPort(3110);
    for (;;) {
      try {
        await app.listen({ port, host: '127.0.0.1' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
        port = await freeTestPort(port + 1);
      }
    }
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;
    const call = async (method: string, path: string, body?: unknown, bearer = owner) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as Rpc };
    };
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const created = await call('POST', '/integrations', {
      name: 'hub',
      provider: 'fakehub',
      url: 'https://hub.example.com',
      auth: { method: 'token', secret: { value: TOKEN } },
      allowed_projects: ['shop'],
      mcp: {
        enabled: true,
        server: { transport: 'stdio', command: 'hub-mcp', args: ['--stdio'], credential_env: 'HUB_TOKEN' },
        modes: ['dev'],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // The node: its sidecars run a scripted stdio server.
    const runtime = new FakeRuntime().script({
      hang: true,
      echo: (data) =>
        data
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Msg)
          .filter((m) => m.id !== undefined)
          .map((m) =>
            JSON.stringify({
              jsonrpc: '2.0',
              id: m.id,
              result:
                m.method === 'initialize'
                  ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hub' } }
                  : m.method === 'tools/list'
                    ? {
                        tools: [
                          { name: 'search', annotations: { readOnlyHint: true } },
                          { name: 'delete_repo', annotations: { readOnlyHint: false } },
                        ],
                      }
                    : { content: [{ type: 'text', text: `found it (${TOKEN})` }] },
            }),
          ),
    });
    const dir = await mkdtemp(join(tmpdir(), 'vibem-mcpsidecar-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const jt = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      ...nodeCapabilities({
        dataDir: new NodeDataDir(join(dir, 'node')),
        env: {},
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
        dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }),
        mcpSidecars: new McpSidecars({ runtime, image: () => 'vibemachine-run:test', nodeId: joined.node.id }),
      }),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');

    // A dev run of the project: its generated entry points at the master, not the server.
    const run = db.repos.runs.create({
      project_id: shop.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    const rpc = (id: number | null, method: string, params?: object) =>
      call(
        'POST',
        `/integrations/hub/mcp`,
        { jsonrpc: '2.0', ...(id !== null ? { id } : {}), method, ...(params ? { params } : {}) },
        runToken,
      );
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    expect(init.status, JSON.stringify(init.body)).toBe(200);
    expect(init.body).toMatchObject({ id: 1, result: { serverInfo: { name: 'hub' } } });
    expect((await rpc(null, 'notifications/initialized')).status).toBe(202);
    const list = await rpc(2, 'tools/list');
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['search']);
    const found = await rpc(3, 'tools/call', { name: 'search', arguments: {} });
    expect(found.body.result.content[0]?.text).toBe('found it (***)');
    const refused = await rpc(4, 'tools/call', { name: 'delete_repo', arguments: {} });
    expect(refused.body.error.code).toBe(-32602);

    expect(runtime.started).toHaveLength(1);
    const started = runtime.started[0]!;
    expect(started.argv).toEqual(['hub-mcp', '--stdio']);
    expect(started.secretEnv).toEqual({ HUB_TOKEN: TOKEN });
    expect(JSON.stringify(started.env)).not.toContain(TOKEN);
    expect(started.limits).toMatchObject({ memoryMb: 256 });
    const calls = db.repos.events
      .list({ type: 'integration.called', limit: 10 })
      .map((e) => [e.data.op, e.data.status]);
    expect(calls.reverse()).toEqual([
      ['mcp:search', 'ok'],
      ['mcp:delete_repo', 'refused'],
    ]);

    // Toggle off: refused at once, and the sidecar is stopped on the node.
    const off = await call('PATCH', '/integrations/hub', { mcp: { enabled: false } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect((await rpc(5, 'tools/list')).status).toBe(404);
    await until(() => runtime.input.get('fake-1')?.closed === true);
  });
});
