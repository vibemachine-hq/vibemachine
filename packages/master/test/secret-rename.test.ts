// Renaming vault secrets and API tokens (task VM-105): a secret rename moves every reference in one transaction
// (settings, accounts, git providers, repo/mirror credentials, automations, MCP env/headers, node env) or is refused with the
// users that cannot follow; the value is re-encrypted under the new name and never logged; the former name still
// resolves. API tokens change their display name only.
import { Writable } from 'node:stream';
import { ExtensionRegistry, type ActivityEvent, type GitProvider, type Secret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/fake.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { migrateGitHosts } from '../src/integrations/git-hosts-migration.js';
import { memoryDb } from './db.js';
import { seedGitProviders } from './legacy-git-providers.js';

class NamedFake extends FakeGitProvider {
  constructor(override readonly name: string) {
    super();
  }
}

const VALUE = 'shared-secret-value-0123456789abcdef';

describe('secret and API token renames (task VM-105)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let vault: SecretVault;
  let tokens: TokenService;
  let owner: string;
  let logs: string;

  beforeEach(async () => {
    db = memoryDb();
    tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NamedFake('builtin') as GitProvider);
    const redactor = new Redactor();
    vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
    logs = '';
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'builtin' }),
      logger: createLogger({ level: 'trace', redactor, destination }),
      redactor,
      vault,
      db,
      tokens,
      extensions: registry,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const api = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}`, ...headers },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const secret = async (name: string) =>
    ((await api('GET', '/secrets')).json().items as Secret[]).find((s) => s.name === name);
  const events = (type: string) => db.repos.events.list({ type, limit: 50 }) as ActivityEvent[];

  /** One secret used by every kind of user; returns the project id. */
  async function useEverywhere(name: string): Promise<{ projectId: string; automationId: string }> {
    expect((await api('POST', '/secrets', { name, value: VALUE })).statusCode).toBe(201);
    expect((await api('POST', '/secrets', { name: 'OTHER', value: 'other-value-0123456789' })).statusCode).toBe(201);
    const project = await api('POST', '/projects', { name: 'Shop' });
    expect(project.statusCode, project.body).toBe(201);
    const projectId = project.json().id as string;
    // Settings: a global companion credential, a project gate hook; the Telegram channel's integration (VM-1693).
    expect((await api('PATCH', '/config', { controllers: { danger_companion_credential: name } })).statusCode).toBe(
      200,
    );
    const telegram = await api('POST', '/integrations', {
      name: 'telegram',
      provider: 'telegram',
      kinds: ['notify'],
      auth: { method: 'token', secret: name },
      settings: { chat_id: '42' },
    });
    expect(telegram.statusCode, telegram.body).toBe(201);
    const hook = await api('PATCH', '/projects/shop/config', {
      gate_hooks: { deploy: { webhook: 'https://ci.example.test/hook', secret: name } },
    });
    expect(hook.statusCode, hook.body).toBe(200);
    // An account, a git provider, a repo with a mirror, an automation and an MCP server.
    db.repos.accounts.create({ provider: 'claude', name: 'claude-api', kind: 'api_key', secret: name });
    const provider = await api('POST', '/git/providers', {
      name: 'gitea-home',
      kind: 'gitea',
      url: 'http://gitea.example.com:3000/',
      token_secret: name,
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const repo = await api('POST', '/projects/shop/repos', {
      name: 'lib',
      remote: 'https://git.example.test/team/lib.git',
      credential: name,
      mirrors: [{ name: 'github', url: 'https://github.example.test/team/lib.git', credential: name }],
    });
    expect(repo.statusCode, repo.body).toBe(201);
    const rule = await api('POST', '/automations', {
      name: 'notify ci',
      when: { events: ['run.ended'] },
      then: { kind: 'webhook', url: 'https://hooks.example.test/in', secret: name },
    });
    expect(rule.statusCode, rule.body).toBe(201);
    const mcp = await api('POST', '/mcp', {
      name: 'web',
      transport: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: `Bearer {{secret:${name}}}`, 'X-Other': '{{secret:OTHER}} {{secret:' + name + '}}' },
      env: { KEY: { secret: name } },
    });
    expect(mcp.statusCode, mcp.body).toBe(200);
    // Env vars of a node (VM-2445): one from the secret, one from an external ref (no vault secret: not listed).
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    db.repos.nodes.update(node.id, { env: [{ name: 'EXTERNAL', secret: 'vault:kv/shop#key', scope: {} }] });
    const env = await api('PUT', '/nodes/pi/env/HUB_LOGIN', { secret: name });
    expect(env.statusCode, env.body).toBe(200);
    return { projectId, automationId: rule.json().id as string };
  }

  it('a rename moves every reference with the secret; the value follows, re-encrypted, never logged', async () => {
    const { automationId } = await useEverywhere('OLD_TOKEN');
    expect((await secret('OLD_TOKEN'))?.used_by).toHaveLength(10);
    expect((await secret('OLD_TOKEN'))?.used_by).toContainEqual({
      kind: 'node_env',
      id: 'pi/HUB_LOGIN',
      label: 'env HUB_LOGIN of node pi',
    });
    const before = (await secret('OLD_TOKEN'))!;

    const res = await api('PATCH', '/secrets/OLD_TOKEN', { name: 'NEW_TOKEN' }, { 'if-match': `"${before.version}"` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ name: 'NEW_TOKEN', version: before.version + 1 });
    expect(
      res
        .json()
        .used_by.map((u: { label: string }) => u.label)
        .sort(),
    ).toEqual(before.used_by!.map((u) => u.label).sort());
    expect(await secret('OLD_TOKEN')).toBeUndefined();
    expect(vault.reveal('NEW_TOKEN')).toBe(VALUE);
    expect(() => vault.reveal('OLD_TOKEN')).toThrow(/not found/);

    // Every reference now names the new secret.
    expect(db.repos.config.get()?.data).toMatchObject({ controllers: { danger_companion_credential: 'NEW_TOKEN' } });
    expect(db.repos.integrations.byName('telegram')?.auth.secret).toBe('NEW_TOKEN');
    expect(db.repos.projects.resolve('shop')?.config_overrides).toMatchObject({
      gate_hooks: { deploy: { secret: 'NEW_TOKEN' } },
    });
    expect(db.repos.accounts.getByName('claude-api')?.secret).toBe('NEW_TOKEN');
    expect(db.repos.integrations.byName('gitea-home')?.auth.secret).toBe('NEW_TOKEN');
    const repo = db.repos.repos.listAll().find((r) => r.name === 'lib')!;
    expect(repo.credential).toBe('NEW_TOKEN');
    expect(repo.mirrors[0]?.credential).toBe('NEW_TOKEN');
    expect(db.repos.automations.get(automationId)?.then).toMatchObject({ secret: 'NEW_TOKEN' });
    const mcp = db.repos.mcpCatalog.get('web')!;
    expect(mcp.headers).toEqual({
      Authorization: 'Bearer {{secret:NEW_TOKEN}}',
      'X-Other': '{{secret:OTHER}} {{secret:NEW_TOKEN}}',
    });
    expect(mcp.env).toEqual({ KEY: '{{secret:NEW_TOKEN}}' });
    expect(db.repos.nodes.list()[0]?.env).toMatchObject([
      { name: 'EXTERNAL', secret: 'vault:kv/shop#key' },
      { name: 'HUB_LOGIN', secret: 'NEW_TOKEN' },
    ]);
    // Nothing references the old name any more.
    expect(JSON.stringify([db.repos.config.get(), db.repos.projects.list(), mcp, repo])).not.toContain('OLD_TOKEN');

    // Audited with names and users, never the value.
    const [event] = events('secret.renamed');
    expect(event).toMatchObject({ data: { from: 'OLD_TOKEN', name: 'NEW_TOKEN' } });
    expect((event!.data as { used_by: string[] }).used_by).toContain('account claude-api');
    expect(JSON.stringify(db.repos.events.list({ limit: 500 }))).not.toContain(VALUE);
    expect(logs).not.toContain(VALUE);
  });

  it('the former name resolves for named inputs and PATCH; DELETE says where it went', async () => {
    await api('POST', '/secrets', { name: 'FIRST', value: VALUE });
    expect((await api('PATCH', '/secrets/FIRST', { name: 'SECOND' })).statusCode).toBe(200);
    // A field naming the old secret gets the current one.
    const provider = await api('POST', '/git/providers', {
      name: 'gitea-home',
      kind: 'gitea',
      url: 'http://gitea.example.com:3000/',
      token_secret: { secret: 'FIRST' },
    });
    expect(provider.statusCode, provider.body).toBe(201);
    expect(provider.json().token_secret).toBe('SECOND');
    // Renaming again by the oldest name follows the chain.
    const again = await api('PATCH', '/secrets/FIRST', { name: 'THIRD' });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().name).toBe('THIRD');
    expect(db.repos.integrations.byName('gitea-home')?.auth.secret).toBe('THIRD');
    const del = await api('DELETE', '/secrets/SECOND');
    expect(del.statusCode).toBe(404);
    expect(del.json().error.message).toContain('renamed to THIRD');
    // A new secret under the old name ends the alias.
    await api('POST', '/secrets', { name: 'FIRST', value: 'another-value-0123456789' });
    const fresh = await api('POST', '/git/providers', {
      name: 'gitea-other',
      kind: 'gitea',
      url: 'http://gitea.example.com:3001/',
      token_secret: 'FIRST',
    });
    expect(fresh.json().token_secret).toBe('FIRST');
  });

  it('refuses a taken name, system secrets, stale versions and references that cannot follow', async () => {
    await api('POST', '/secrets', { name: 'A_SECRET', value: VALUE });
    await api('POST', '/secrets', { name: 'B_SECRET', value: 'other-value-0123456789' });
    const taken = await api('PATCH', '/secrets/A_SECRET', { name: 'B_SECRET' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.message).toContain('B_SECRET already exists');
    expect((await api('PATCH', '/secrets/A_SECRET', { name: 'VIBEM_DEPLOY_KEY_shop' })).statusCode).toBe(409);
    expect((await api('PATCH', '/secrets/MISSING', { name: 'X' })).statusCode).toBe(404);
    expect((await api('PATCH', '/secrets/A_SECRET', { name: 'bad name' })).statusCode).toBe(400);
    expect((await api('PATCH', '/secrets/A_SECRET', { name: 'C' }, { 'if-match': '"99"' })).statusCode).toBe(409);

    // The env-seeded provider takes its secret name from VIBEM_GITEA_TOKEN_SECRET: the rename is refused, listing it,
    // and nothing changes.
    seedGitProviders(db, [{ name: 'gitea', kind: 'gitea', env: true, token_secret: 'A_SECRET' }]);
    migrateGitHosts(db);
    db.repos.accounts.create({ provider: 'claude', name: 'claude-api', kind: 'api_key', secret: 'A_SECRET' });
    const refused = await api('PATCH', '/secrets/A_SECRET', { name: 'RENAMED' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({
      details: {
        reason: 'in_use',
        used_by: [{ kind: 'integration', label: expect.stringContaining('VIBEM_GITEA_TOKEN_SECRET') }],
      },
    });
    expect(vault.reveal('A_SECRET')).toBe(VALUE);
    expect(await secret('RENAMED')).toBeUndefined();
    expect(db.repos.accounts.getByName('claude-api')?.secret).toBe('A_SECRET');
    expect(events('secret.renamed')).toHaveLength(0);
  });

  it('an API token changes its display name only', async () => {
    const created = tokens.create({ scope: 'controller:global', name: 'laptop' });
    const before = db.repos.apiTokens.get(created.token.id)!;
    const res = await api(
      'PATCH',
      `/tokens/${created.token.id}`,
      { name: '  work laptop ' },
      {
        'if-match': `"${before.version}"`,
      },
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: created.token.id, name: 'work laptop', scope: 'controller:global' });
    // The same secret still authenticates.
    expect(tokens.resolve(created.secret)?.token.name).toBe('work laptop');
    expect(events('token.renamed')[0]).toMatchObject({
      data: { id: created.token.id, from: 'laptop', name: 'work laptop', scope: 'controller:global' },
    });
    expect(JSON.stringify(events('token.renamed'))).not.toContain(created.secret);
    expect((await api('PATCH', `/tokens/${created.token.id}`, { name: 'x' }, { 'if-match': '"1"' })).statusCode).toBe(
      409,
    );
    expect((await api('PATCH', '/tokens/01ARZ3NDEKTSV4RRFFQ69G5FAV', { name: 'x' })).statusCode).toBe(404);
    expect((await api('PATCH', `/tokens/${created.token.id}`, { name: 'a\u0007b' })).statusCode).toBe(400);
  });
});
