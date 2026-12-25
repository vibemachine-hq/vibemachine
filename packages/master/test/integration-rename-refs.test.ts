/**
 * A renamed secrets integration takes the external refs that name it along (task VM-2322): in integration credentials,
 * MCP servers, pipelines and node env vars, inside the rename. So they outlive the rename event and a new integration
 * that takes the old name.
 */
import { randomBytes } from 'node:crypto';
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { VaultIntegrationAdapter } from '../src/integrations/secrets-vault.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { FakeVault } from './fake-vault.js';

const ROOT = 'hvs.fake-root-token-9876'; // secret-scan: allow (fake)
const ref = (integration: string, key = 'token') => `${integration}:secret/ci#${key}`;

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let nodeId: string;

const call = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
};

beforeEach(async () => {
  db = memoryDb();
  const fake = new FakeVault();
  fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
  fake.put('secret/ci', { token: 'ci-token-from-vault-4711', hook: 'hook-key-from-vault-0815' }); // secret-scan: allow (fake)
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  nodeId = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: randomBytes(32) }),
    extensions: new ExtensionRegistry()
      .register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch }))
      .register('adapter', new FakeIntegrationAdapter('fakehub', ['git'])),
  });
  await app.ready();
  for (const name of ['vault-main', 'vault-other']) {
    await call('POST', '/integrations', {
      name,
      provider: 'vault',
      url: 'https://vault.example.com:8200',
      auth: { method: 'token', secret: { value: ROOT } },
    });
  }
  await call('POST', '/integrations', {
    name: 'hub',
    provider: 'fakehub',
    url: 'https://hub.example.com',
    auth: { method: 'token', secret: ref('vault-main'), extra: { hook: ref('vault-other') } },
  });
  await call('POST', '/mcp', {
    name: 'jira',
    transport: 'stdio',
    command: 'jira-mcp',
    env: { TOKEN: `{{secret:${ref('vault-main')}}}`, OTHER: `{{secret:${ref('vault-other')}}}` },
  });
  await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `
name: deploy
triggers: [{type: webhook, secret: "${ref('vault-main', 'hook')}"}]
secrets: [{env: TOKEN, secret: "${ref('vault-main')}"}, {env: OTHER, secret: "${ref('vault-other')}"}]
steps: [{name: up, target: {http: {url: "https://ci.example.com", headers: {authorization: {secret: "${ref('vault-main')}"}}}}}]`,
  });
  // The integration's name in another case names it too.
  await call('PUT', `/nodes/${nodeId}/env/TOKEN`, { secret: ref('Vault-Main') });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const stored = () => {
  const hub = db.repos.integrations.byName('hub')!;
  const p = db.repos.pipelines.list()[0]!;
  return {
    integration: [hub.auth.secret, hub.auth.extra.hook],
    mcp: db.repos.mcpCatalog.list().find((m) => m.name === 'jira')!.env,
    pipeline: [p.triggers[0], p.secrets.map((s) => s.secret), p.steps[0]!.target.http?.headers],
    node: db.repos.nodes.get(nodeId)!.env!.map((e) => e.secret),
  };
};
const expected = (name: string, node = name) => ({
  integration: [ref(name), ref('vault-other')],
  mcp: { TOKEN: `{{secret:${ref(name)}}}`, OTHER: `{{secret:${ref('vault-other')}}}` },
  pipeline: [
    expect.objectContaining({ secret: ref(name, 'hook') }),
    [ref(name), ref('vault-other')],
    { authorization: { secret: ref(name) } },
  ],
  node: [ref(node)],
});

it('every stored ref follows the new name; refs through another integration stay', async () => {
  expect(stored()).toEqual(expected('vault-main', 'Vault-Main'));
  await call('PATCH', '/integrations/vault-main', { name: 'vault-corp' });
  expect(stored()).toEqual(expected('vault-corp'));
});

it('a new name no ref can hold leaves the refs, which resolve through the former name', async () => {
  await call('PATCH', '/integrations/vault-main', { name: 'Corp vault' });
  expect(stored()).toEqual(expected('vault-main', 'Vault-Main'));
  // Saving the pipeline or the MCP server again is accepted.
  await call('PATCH', '/mcp/jira', { env: { TOKEN: `{{secret:${ref('vault-main')}}}` } });
  await call('PATCH', '/pipelines/deploy?project=shop', { secrets: [{ env: 'TOKEN', secret: ref('vault-main') }] });
});
