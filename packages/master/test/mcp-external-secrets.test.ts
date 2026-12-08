// External secret refs in MCP server env and headers (task VM-1217, SPEC §17.44.4): `{{secret:<integration>:<mount>/
// <path>#<key>}}` (or `{"secret": ref}`) names a key in a HashiCorp Vault `secrets` integration. Checked on write (the
// integration exists and serves secrets), read async before a run's session env is answered (project scope), delivered
// under `secretEnvName(ref)` (the node renders `{{secret:NAME}}` as `${NAME}`), never a stale value when Vault is down.
// Against the in-memory Vault of `test/fake-vault.ts`.
import { renderMcpConfig } from '@vibem/agent-adapters';
import { ExtensionRegistry, nodeSecretRefs, secretEnvName, type McpServer } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import type { HttpError } from '../src/errors.js';
import { EventBus } from '../src/events/index.js';
import { VaultIntegrationAdapter } from '../src/integrations/secrets-vault.js';
import { IntegrationService } from '../src/integrations/service.js';
import { McpService } from '../src/mcp/index.js';
import { Redactor } from '../src/redact.js';
import { InlineSecrets, SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { FakeVault } from './fake-vault.js';

const ROOT = 'hvs.fake-root-token-1234';
const JIRA_TOKEN = 'jira-token-from-vault-0001'; // secret-scan: allow (fake test value)
const REF = 'vault-main:secret/vibem/jira#token';

describe('external secret refs in MCP servers (VM-1217)', () => {
  let mdb: MasterDatabase;
  let fake: FakeVault;
  let vault: SecretVault;
  let integrations: IntegrationService;
  let mcp: McpService;
  let clock: number;

  beforeEach(() => {
    mdb = memoryDb();
    clock = Date.parse('2026-12-08T10:00:00Z');
    fake = new FakeVault();
    fake.tokens.set(ROOT, { name: 'root', policies: ['root'] });
    fake.put('secret/vibem/jira', { token: JIRA_TOKEN });
    const registry = new ExtensionRegistry()
      .register('adapter', new FakeIntegrationAdapter('fakehub', ['git']))
      .register('adapter', new VaultIntegrationAdapter({ fetch: fake.fetch, now: () => clock }));
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const redactor = new Redactor();
    vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor });
    integrations = new IntegrationService({
      repos: mdb.repos,
      registry,
      vault,
      inline: new InlineSecrets(vault, events),
      events,
      secretCacheSeconds: () => 60,
      registerSecret: (v) => redactor.addSecret(v),
      now: () => clock,
    });
    vault.attachExternal(integrations.externalSecrets);
    mcp = new McpService({ repos: mdb.repos, vault, inline: new InlineSecrets(vault, events) });
    mdb.repos.config.put({ mcp: { dev: ['jira'] } } as never);
  });
  afterEach(() => mdb.close());

  const addVault = (allowed: string[] = []) =>
    integrations.create(
      {
        name: 'vault-main',
        provider: 'vault',
        url: 'https://vault.example.com:8200',
        auth: { method: 'token', secret: { value: ROOT } },
        allowed_projects: allowed,
      },
      'owner',
    );
  const addJira = (env: Record<string, string | { secret: string }>, headers?: Record<string, string>) =>
    mcp.create({
      name: 'jira',
      transport: headers ? 'http' : 'stdio',
      ...(headers ? { url: 'https://jira.example.com/mcp', headers } : { command: 'jira-mcp', env }),
      providers: ['claude'],
    } as never);
  const refused = (fn: () => unknown): HttpError => {
    try {
      fn();
    } catch (err) {
      return err as HttpError;
    }
    throw new Error('expected a refusal');
  };

  it('a write takes {{secret:<ref>}} and {"secret": ref} naming a secrets integration; others are 400', () => {
    addVault();
    const entry = addJira({
      JIRA_TOKEN: `{{secret:${REF}}}`,
      JIRA_OTHER: { secret: 'vault-main:secret/vibem/jira#other' },
    });
    expect(entry.env).toEqual({
      JIRA_TOKEN: `{{secret:${REF}}}`,
      JIRA_OTHER: '{{secret:vault-main:secret/vibem/jira#other}}',
    });
    mcp.delete('jira');
    // An unknown integration, one that is not a secrets backend, a missing vault secret: all listed, 400.
    integrations.create(
      { name: 'chat', provider: 'fakehub', url: 'https://hub.example.com', auth: { method: 'none' } },
      'owner',
    );
    const err = refused(() =>
      addJira({
        A: '{{secret:nowhere:secret/x#y}}',
        B: '{{secret:chat:secret/x#y}}',
        C: '{{secret:NOT_IN_VAULT}}',
      }),
    );
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('nowhere:secret/x#y: no integration named nowhere');
    expect(err.message).toContain('chat:secret/x#y: chat is not a secrets integration');
    expect(err.message).toContain('secret NOT_IN_VAULT is not in the vault');
  });

  it('a run gets the value under its env name, read before the session env is built; the node renders it', async () => {
    addVault();
    const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
    vault.put({ name: 'PLAIN', value: 'plain-value-1234', project_ids: [] });
    addJira({}, { Authorization: `Bearer {{secret:${REF}}}`, 'X-Plain': '{{secret:PLAIN}}' });
    const run = { project_id: project.id, mode: 'dev', provider: 'claude' as const };
    expect(await mcp.warmSessionSecrets(run)).toEqual([]);
    const env = mcp.sessionSecrets(run);
    const name = secretEnvName(REF);
    expect(name).toMatch(/^VIBEM_EXT_VAULT_MAIN_TOKEN_[0-9A-F]{8}$/);
    expect(env).toEqual({ [name]: JIRA_TOKEN, PLAIN: 'plain-value-1234' });
    // What run.start carries (dispatch maps values with nodeSecretRefs) and what the node renders from it.
    const entry = mcp.get('jira') as McpServer;
    const headers = Object.fromEntries(Object.entries(entry.headers).map(([k, v]) => [k, nodeSecretRefs(v)]));
    expect(headers).toEqual({ Authorization: `Bearer {{secret:${name}}}`, 'X-Plain': '{{secret:PLAIN}}' });
    const rendered = renderMcpConfig('claude', [{ ...entry, env: {}, headers, tool_allowlist: [] } as never], {
      ...env,
    });
    expect(rendered.skipped).toEqual([]);
    expect(JSON.stringify(rendered)).toContain(`\${${name}}`);
    expect(JSON.stringify(rendered)).not.toContain('vault-main:');
  });

  it('Vault down: the ref is left out with the reason (no stale value); a project the integration does not allow gets nothing', async () => {
    addVault();
    const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
    addJira({ JIRA_TOKEN: `{{secret:${REF}}}` });
    const run = { project_id: project.id, mode: 'dev', provider: 'claude' as const };
    await mcp.warmSessionSecrets(run);
    expect(mcp.sessionSecrets(run)).toEqual({ [secretEnvName(REF)]: JIRA_TOKEN });
    // Past the TTL with Vault down: nothing delivered, the failure names the ref and the integration.
    clock += 120_000;
    fake.down = true;
    const failed = await mcp.warmSessionSecrets(run);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.ref).toBe(REF);
    expect(failed[0]!.error).toContain('vault-main');
    expect(failed[0]!.error).not.toContain(JIRA_TOKEN);
    expect(mcp.sessionSecrets(run)).toEqual({});
    // Back up: delivered again.
    fake.down = false;
    expect(await mcp.warmSessionSecrets(run)).toEqual([]);
    expect(mcp.sessionSecrets(run)).toEqual({ [secretEnvName(REF)]: JIRA_TOKEN });
    // Scoped: an integration limited to another project gives this project's runs nothing.
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const v = integrations.get('vault-main');
    integrations.patch(v.id, { allowed_projects: [other.id] }, undefined, 'owner');
    const denied = await mcp.warmSessionSecrets(run);
    expect(denied[0]?.error).toContain('not allowed for this project');
    expect(mcp.sessionSecrets(run)).toEqual({});
  });

  it('an MCP check reads the ref first and starts the server with the value', async () => {
    addVault();
    addJira({ JIRA_TOKEN: `{{secret:${REF}}}` });
    const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    let sent: Record<string, string> | undefined;
    mcp.nodes = {
      connectedNodes: () => [node],
      channelSecure: () => true,
      mcpCheck: (_id: string, server: { env: Record<string, string> }) => {
        sent = server.env;
        return Promise.resolve({ ok: true, tools: [], schema_tokens: 0, ms: 1, error: null });
      },
    } as never;
    await mcp.check('jira');
    expect(sent).toEqual({ JIRA_TOKEN: JIRA_TOKEN });
  });

  it('secretEnvName and nodeSecretRefs leave vault names alone and give each ref its own name', () => {
    expect(secretEnvName('SENTRY_TOKEN')).toBe('SENTRY_TOKEN');
    expect(secretEnvName('vault-main:kv/a#token')).not.toBe(secretEnvName('vault-main:kv/b#token'));
    expect(nodeSecretRefs('Bearer {{secret:SENTRY_TOKEN}} ${HOME}')).toBe('Bearer {{secret:SENTRY_TOKEN}} ${HOME}');
    expect(nodeSecretRefs('{{secret:vault-main:kv/a#token}}/{{secret:X}}')).toBe(
      `{{secret:${secretEnvName('vault-main:kv/a#token')}}}/{{secret:X}}`,
    );
  });
});
