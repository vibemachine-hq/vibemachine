// External secret refs in MCP server env and node env vars over the node channel (tasks VM-1217, VM-1221): a real master and node agent. A dev
// run whose MCP server names `{{secret:vault-main:secret/vibem/jira#token}}` gets the value read from the (in-memory)
// Vault in its session secrets under `secretEnvName(ref)` — read async before the answer, so the first request has
// it — and its run.start would name that variable; with Vault down past the TTL the value is left out, never stale.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry, secretEnvName } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { VaultIntegrationAdapter } from '../../master/src/integrations/secrets-vault.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { SecretVault } from '../../master/src/secrets/index.js';
import { memoryDb } from '../../master/test/db.js';
import { FakeVault } from '../../master/test/fake-vault.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, NodeDataDir, joinMaster, nodeCapabilities, nodeHello } from '../src/index.js';

const ROOT = 'hvs.fake-root-token-1234';
const JIRA_TOKEN = 'jira-token-from-vault-0001'; // secret-scan: allow (fake test value)
const REF = 'vault-main:secret/vibem/jira#token';
const NPM_TOKEN = 'npm-token-from-vault-0002'; // secret-scan: allow (fake test value)
const NPM_REF = 'vault-main:secret/vibem/npm#token';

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

describe('external secret refs in MCP env and node env over the node channel (VM-1217, VM-1221)', () => {
  it('the first secrets request of a run carries the value read from Vault; Vault down leaves it out', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 4), redactor });
    const fake = new FakeVault();
    fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
    fake.put('secret/vibem/jira', { token: JIRA_TOKEN });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor }),
      redactor,
      vault,
      db,
      tokens,
      git: new FakeGitProvider(),
      // Registered before the built-ins, so the master's `vault` adapter talks to the in-memory Vault.
      extensions: new ExtensionRegistry().register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch })),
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
    const created = await call('POST', '/integrations', {
      name: 'vault-main',
      provider: 'vault',
      url: 'https://vault.example.com:8200',
      auth: { method: 'token', secret: { value: ROOT } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const unknown = await call('POST', '/mcp', {
      name: 'jira',
      transport: 'stdio',
      command: 'jira-mcp',
      env: { JIRA_TOKEN: '{{secret:nowhere:secret/x#y}}' },
    });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain('no integration named nowhere');
    const server = await call('POST', '/mcp', {
      name: 'jira',
      transport: 'stdio',
      command: 'jira-mcp',
      env: { JIRA_TOKEN: { secret: REF } },
    });
    expect(server.status, JSON.stringify(server.body)).toBe(200);
    expect(await call('PATCH', '/projects/shop/config', { mcp: { dev: ['jira'] } })).toMatchObject({ status: 200 });

    const dir = await mkdtemp(join(tmpdir(), 'vibem-mcpext-'));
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
    const name = secretEnvName(REF);
    // A node env var backed by a ref (VM-1221): checked on write; one scoped to another project never reaches the run.
    fake.put('secret/vibem/npm', { token: NPM_TOKEN });
    const nodeId = joined.node.id;
    const badEnv = await call('PUT', `/nodes/${nodeId}/env/NPM_TOKEN`, { secret: 'nowhere:secret/x#y' });
    expect(badEnv.status).toBe(400);
    expect(JSON.stringify(badEnv.body)).toContain('no integration named nowhere');
    const setEnv = await call('PUT', `/nodes/${nodeId}/env/NPM_TOKEN`, { secret: NPM_REF });
    expect(setEnv.status, JSON.stringify(setEnv.body)).toBe(200);
    db.repos.projects.create({ slug: 'other', name: 'Other' });
    const scoped = await call('PUT', `/nodes/${nodeId}/env/OTHER_TOKEN`, {
      secret: 'vault-main:secret/vibem/other#token',
      scope: { projects: ['other'] },
    });
    expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
    // Nothing was read before: the request itself waits for Vault.
    const env = await agent.requestSecrets(run.id);
    expect(env[name]).toBe(JIRA_TOKEN);
    expect(env.NPM_TOKEN).toBe(NPM_TOKEN);
    expect(env.OTHER_TOKEN).toBeUndefined();
    expect(Object.keys(env).some((k) => k.includes(':'))).toBe(false);
    expect(redactor.redactString(`t=${JIRA_TOKEN}`)).not.toContain(JIRA_TOKEN);

    // No cache (`integrations.secret_cache_seconds: 0` = read on every use) and Vault down: not delivered, never the
    // value read before; the rest of the session env still is.
    expect(await call('PATCH', '/config', { integrations: { secret_cache_seconds: 0 } })).toMatchObject({
      status: 200,
    });
    fake.down = true;
    const down = await agent.requestSecrets(run.id);
    expect(down[name]).toBeUndefined();
    expect(down.NPM_TOKEN).toBeUndefined();
    expect(Object.values(down)).not.toContain(JIRA_TOKEN);
    expect(down.VIBEM_TOKEN).toBeTruthy();
  });
});
