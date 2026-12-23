// Per-run tokens for MCP servers inside run containers (SPEC §17.44.6 "Exception", task VM-1205): the container form
// needs a provider that mints and the owner's confirmation; the generated entry carries the token variable, never the
// credential; a run gets a token scoped to its project's repos (write only with write_tools + ops_write), revoked at
// run end, by the sweep for ended runs, and closed without a call once a failing revoke's token expired.
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { PermissionService } from '../auth/permissions.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { IntegrationMcpProxy, runTokenEnv } from './mcp-proxy.js';
import { McpRunTokens } from './mcp-run-tokens.js';
import { IntegrationOpsService } from './ops.js';
import { IntegrationService } from './service.js';

const CREDENTIAL = 'integration-own-credential-98765';

describe('per-run MCP tokens (VM-1205)', () => {
  let mdb: MasterDatabase;
  let service: IntegrationService;
  let adapter: FakeIntegrationAdapter;
  let tokens: McpRunTokens;
  let proxy: IntegrationMcpProxy;
  let projectId: string;
  let published: [string, Record<string, unknown>][];
  let registered: string[];
  let now: number;

  const container = { transport: 'container' as const, command: 'npx', args: ['-y', 'hub-mcp'], env: { HUB: 'x' } };

  beforeEach(() => {
    mdb = memoryDb();
    published = [];
    registered = [];
    now = Date.now();
    projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    for (const [name, remote] of [
      ['app', 'https://hub.example.com/acme/shop-app.git'],
      ['docs', 'https://hub.example.com/acme/shop-docs.git'],
      ['elsewhere', 'https://git.example.org/acme/other.git'],
    ] as const) {
      mdb.repos.repos.create({ provider_access: true, project_id: projectId, name, role: 'code', remote });
    }
    // Not set by the owner (VM-2270): in no token.
    const added = { name: 'added', remote: 'https://hub.example.com/acme/shop-added.git' };
    mdb.repos.repos.create({ project_id: projectId, role: 'code', ...added });
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
    adapter = new FakeIntegrationAdapter('fakehub', ['git', 'mcp']);
    service = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry().register('adapter', adapter),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    const ops = new IntegrationOpsService({
      integrations: service,
      repos: mdb.repos,
      permissions: new PermissionService(mdb.repos),
      events,
      ratePerMinute: () => 60,
    });
    proxy = new IntegrationMcpProxy({ integrations: service, ops, repos: mdb.repos });
    tokens = new McpRunTokens({
      integrations: service,
      ops,
      repos: mdb.repos,
      registerSecret: (v) => registered.push(v),
      publish: (type, _row, data) => published.push([type, data]),
      now: () => now,
    });
    service.create(
      {
        name: 'hub',
        provider: 'fakehub',
        url: 'https://hub.example.com',
        auth: { method: 'token', secret: { value: CREDENTIAL } },
        allowed_projects: [projectId],
      },
      'owner',
    );
  });
  afterEach(() => mdb.close());

  const run = (mode = 'dev', status = 'running') =>
    mdb.repos.runs.create({
      project_id: projectId,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
    } as never);
  const enable = (extra: object = {}) =>
    service.patch(
      'hub',
      {
        mcp: { enabled: true, server: container, modes: ['dev', 'controller'], confirm_token_in_runs: true, ...extra },
      },
      undefined,
      'owner',
    );

  it('needs a provider that mints and the owner’s confirmation, kept while the form stays', () => {
    expect(() => service.patch('hub', { mcp: { enabled: true, server: container } }, undefined, 'owner')).toThrow(
      /confirm it/,
    );
    enable();
    const mcp = service.rowOf('hub').mcp as Record<string, unknown>;
    expect(mcp.token_in_runs).toMatchObject({ confirmed_by: 'owner' });
    expect(mcp.server).toEqual({ ...container, token_env: 'MCP_TOKEN', ttl_minutes: 120 });
    // Off and on again: the confirmation stays with the form.
    service.patch('hub', { mcp: { enabled: false } }, undefined, 'owner');
    service.patch('hub', { mcp: { enabled: true } }, undefined, 'owner');
    // Another form drops it; coming back needs a new confirmation.
    service.patch(
      'hub',
      { mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp.hub.example.com/mcp' } } },
      undefined,
      'owner',
    );
    expect((service.rowOf('hub').mcp as Record<string, unknown>).token_in_runs).toBeUndefined();
    expect(() => service.patch('hub', { mcp: { enabled: true, server: container } }, undefined, 'owner')).toThrow(
      /confirm it/,
    );
    // A provider without a minter cannot use the form at all.
    (adapter as { runTokens?: unknown }).runTokens = undefined;
    expect(() => enable()).toThrow(/cannot mint/);
  });

  it('the view says whether the row can mint and what setup it lacks (VM-1210)', () => {
    expect(service.get('hub').run_tokens).toEqual({ problem: null });
    const minter = adapter.runTokens;
    (adapter as { runTokens?: unknown }).runTokens = {
      ...minter,
      unavailable: ({ extra }: { extra: readonly string[] }) => (extra.includes('app_key') ? null : 'missing app_key'),
    };
    expect(service.get('hub').run_tokens).toEqual({ problem: 'missing app_key' });
    service.patch(
      'hub',
      { auth: { method: 'token', extra: { app_key: { value: 'pem-value-12345' } } } },
      undefined,
      'owner',
    );
    expect(service.get('hub').run_tokens).toEqual({ problem: null });
    expect(JSON.stringify(service.get('hub'))).not.toContain('pem-value-12345');
    (adapter as { runTokens?: unknown }).runTokens = undefined;
    expect(service.get('hub').run_tokens).toBeNull();
  });

  it('generates an in-container entry with the token variable; the proxy refuses it', async () => {
    enable();
    const id = service.rowOf('hub').id;
    const [entry] = proxy.entries(projectId, 'dev');
    expect(entry).toMatchObject({
      name: 'integration-hub',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'hub-mcp'],
      url: null,
      env: { HUB: 'x', MCP_TOKEN: `\${${runTokenEnv(id)}}` },
      headers: {},
    });
    expect(JSON.stringify(entry)).not.toContain(CREDENTIAL);
    const r = run();
    await expect(
      proxy.handle(
        'hub',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { grant: { kind: 'run', run: r.id, project: projectId } },
        'run',
        {},
      ),
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'mcp_in_container' } });
  });

  it('mints a scoped read-only token per run, revokes it at run end and never hands out the credential', async () => {
    enable();
    const id = service.rowOf('hub').id;
    const r = run();
    const env = await tokens.forRun(r.id);
    expect(Object.keys(env)).toEqual([runTokenEnv(id)]);
    expect(env[runTokenEnv(id)]).toMatch(/^fake-run-token-/);
    expect(JSON.stringify(env)).not.toContain(CREDENTIAL);
    expect(registered).toEqual([env[runTokenEnv(id)]]);
    expect(adapter.minted[0]).toMatchObject({
      run_id: r.id,
      repos: ['shop-app', 'shop-docs'],
      write: false,
      ttl_s: 7200,
    });
    // Modes outside the toggle and ended runs get none.
    expect(await tokens.forRun(run('test').id)).toEqual({});
    expect(await tokens.forRun(run('dev', 'succeeded').id)).toEqual({});

    expect(await tokens.revokeRun(r.id)).toBe(1);
    expect(adapter.revoked).toEqual(['tok-1']);
    expect(await tokens.revokeRun(r.id)).toBe(0);
    expect(published.map(([t]) => t)).toEqual(['integration.token_minted', 'integration.token_revoked']);
    expect(JSON.stringify(published)).not.toContain('fake-run-token');
  });

  it('writes only with write_tools and the run’s ops_write (a controller may write by default)', async () => {
    enable({ write_tools: true });
    await tokens.forRun(run('dev').id);
    await tokens.forRun(run('controller').id);
    expect(adapter.minted.map((m) => m.write)).toEqual([false, true]);
  });

  it('a second ask replaces the token; a failed mint leaves the variable out', async () => {
    enable();
    const r = run();
    await tokens.forRun(r.id);
    await tokens.forRun(r.id);
    expect(adapter.revoked).toEqual(['tok-1']);
    adapter.mintFails = 'provider said no';
    expect(await tokens.forRun(run().id)).toEqual({});
    const failed = published.find(([t]) => t === 'integration.token_failed')!;
    expect(String(failed[1].error)).toContain('provider said no');
    expect(String(failed[1].error)).not.toContain(CREDENTIAL);
  });

  it('the sweep revokes tokens of ended runs, retries failures and closes expired ones', async () => {
    enable({ server: { ...container, ttl_minutes: 10 } });
    const a = run();
    const b = run();
    await tokens.forRun(a.id);
    await tokens.forRun(b.id);
    mdb.repos.runs.update(a.id, { status: 'failed' } as never);
    adapter.revokeFails = 'HTTP 503';
    expect(await tokens.sweep()).toBe(0);
    expect(mdb.repos.integrationRunTokens.open()).toHaveLength(2);
    expect(mdb.repos.integrationRunTokens.forRun(a.id)[0]!.revoke_error).toContain('503');
    now += 11 * 60_000; // past its expiry: closed without the provider
    expect(await tokens.sweep()).toBe(1);
    adapter.revokeFails = null;
    mdb.repos.runs.update(b.id, { status: 'stopped' } as never);
    expect(await tokens.sweep()).toBe(1);
    expect(adapter.revoked).toEqual(['tok-2']);
    expect(mdb.repos.integrationRunTokens.open()).toEqual([]);
  });
});
