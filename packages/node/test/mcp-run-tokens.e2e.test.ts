// Per-run MCP tokens over the node channel (task VM-1205): a real master and node agent. A dev run of the project whose
// integration runs its MCP server inside run containers gets a freshly minted token in its session secrets (never the
// integration's credential), its MCP entry names that variable, and the run's end revokes the token.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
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
import { NodeAgent, NodeDataDir, joinMaster, nodeCapabilities, nodeHello } from '../src/index.js';

const TOKEN = 'integration-credential-abcdef123456';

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

describe('per-run MCP tokens over the node channel (VM-1205)', () => {
  it('a run gets a minted token in its session secrets, never the credential; its end revokes it', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 4), redactor });
    const adapter = new FakeIntegrationAdapter('fakehub', ['git', 'mcp']);
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor }),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider(),
      extensions: new ExtensionRegistry().register('adapter', adapter),
    });
    let port = await freeTestPort(3111);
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
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${owner}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
    };
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.repos.create({
      provider_access: true,
      project_id: shop.id,
      name: 'app',
      role: 'code',
      remote: 'https://hub.example.com/acme/shop-app.git',
    });
    const server = { transport: 'container', command: 'hub-mcp', token_env: 'HUB_TOKEN' };
    const refused = await call('POST', '/integrations', {
      name: 'hub',
      provider: 'fakehub',
      url: 'https://hub.example.com',
      auth: { method: 'token', secret: { value: TOKEN } },
      allowed_projects: ['shop'],
      mcp: { enabled: true, server, modes: ['dev'] },
    });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('confirmation_required');
    const created = await call('POST', '/integrations', {
      name: 'hub',
      provider: 'fakehub',
      url: 'https://hub.example.com',
      auth: { method: 'token', secret: { value: TOKEN } },
      allowed_projects: ['shop'],
      mcp: { enabled: true, server, modes: ['dev'], confirm_token_in_runs: true },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const integrationId = String(created.body.id);
    const variable = `VIBEM_MCP_TOKEN_${integrationId}`;

    const mcp = await call('GET', '/projects/shop/mcp?mode=dev');
    expect(JSON.stringify(mcp.body)).toContain(`"HUB_TOKEN":"\${${variable}}"`);
    expect(JSON.stringify(mcp.body)).not.toContain(TOKEN);

    const dir = await mkdtemp(join(tmpdir(), 'vibem-mcptokens-'));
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
      }),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');

    const run = db.repos.runs.create({
      project_id: shop.id,
      node_id: joined.node.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const env = await agent.requestSecrets(run.id);
    expect(env[variable]).toMatch(/^fake-run-token-/);
    expect(Object.values(env)).not.toContain(TOKEN);
    expect(adapter.minted).toHaveLength(1);
    expect(adapter.minted[0]).toMatchObject({ run_id: run.id, repos: ['shop-app'], write: false });

    // The run ends: its token is revoked.
    app.runs!.end(db.repos.runs.get(run.id) as never, 'succeeded', 'done', 'system');
    await until(() => adapter.revoked.length === 1);
    expect(adapter.revoked).toEqual([adapter.minted[0]!.ref]);
    expect(db.repos.integrationRunTokens.open()).toEqual([]);
  });
});
